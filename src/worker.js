let _kisTokenCache = { key: null, token: null, expiresAt: 0 };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, X-Alpaca-Key, X-Alpaca-Secret, X-Kis-Key, X-Kis-Secret, X-Kis-Nq, X-Kis-Es, X-Tg-Token, X-Tg-Chat-Id",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    env = applyUserEnv(request, env);
    await ensureAllTables(env);

    // 정적 자산 서빙 (Worker Assets 바인딩이 있을 때 루트/HTML 서빙)
    if (!url.pathname.startsWith("/api/")) {
      if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
        return env.ASSETS.fetch(request);
      }
      return new Response("Premarket Scalping Dashboard V2.4 Shared Worker Running", { status: 200 });
    }

    // [GET] 대시보드 전체 데이터 + 장전/정규장 스냅샷 보완 + 감시 종목 + 누적 성과
    if (url.pathname === "/api/dashboard" && request.method === "GET") {
      const debugErrors = [];
      let today = "";
      let isDst = false;
      let isRegularOpen = false;
      let isPremarketOpen = false;

      try {
        today = getETDateString();
        const win = getRegularMarketWindowUTC(today);
        isDst = win.isDst;
        const etMins = getETMinutes();
        isRegularOpen = etMins >= 570 && etMins < 960;
        isPremarketOpen = etMins >= 360 && etMins < 565;
      } catch (e) {
        debugErrors.push("시간 계산 오류: " + e.message);
        today = new Date().toISOString().slice(0, 10);
      }

      let context = null;
      try {
        context = await env.DB.prepare(
          "SELECT * FROM market_context WHERE trade_date = ?"
        ).bind(today).first();
      } catch (e) {
        debugErrors.push("market_context 조회 오류: " + e.message);
      }

      let marketPreview = null;
      if (env.ALPACA_API_KEY && env.ALPACA_SECRET_KEY) {
        try {
          marketPreview = await fetchPreMarketSnapshot(today, env, isRegularOpen);
        } catch (e) {
          marketPreview = {
            mode: "ERROR",
            regime_code: "CLOSED",
            regime_label_kr: `시황 스냅샷 조회 오류: ${e.message}`,
          };
          debugErrors.push("스냅샷 오류: " + e.message);
        }
      }

      let watchlist = [];
      try {
        const { results } = await env.DB.prepare(
          "SELECT ticker FROM watchlist ORDER BY added_at ASC"
        ).all();
        watchlist = (results || []).map((w) => w.ticker);
      } catch (e) {
        debugErrors.push("watchlist 조회 오류: " + e.message);
      }

      let signals = [];
      try {
        const { results } = await env.DB.prepare(`
          SELECT s.*, t.target_first_rate, t.stop_first_rate, t.eod_open_rate, t.sample_runs
          FROM trade_signals s
          LEFT JOIN timemachine_stats t
            ON s.trade_date = t.trade_date AND s.ticker = t.ticker AND s.rule_name = t.rule_name
          WHERE s.trade_date = ?
          ORDER BY s.signal_time DESC
        `).bind(today).all();
        signals = results || [];
      } catch (e) {
        debugErrors.push("trade_signals 조회 오류: " + e.message);
      }

      let perfStats = null;
      try {
        perfStats = await env.DB.prepare(`
          SELECT
            COUNT(*) AS total_count,
            ROUND(AVG(ret_15m), 2) AS avg_15m,
            ROUND(AVG(ret_30m), 2) AS avg_30m,
            ROUND(AVG(ret_60m), 2) AS avg_60m,
            ROUND(AVG(ret_120m), 2) AS avg_120m,
            ROUND(AVG(rule_return_pct), 2) AS avg_eod,
            ROUND(AVG(peak_pct), 2) AS avg_peak_pct,
            ROUND(AVG(peak_mins), 0) AS avg_peak_mins,
            SUM(CASE WHEN rule_outcome = 'WIN' THEN 1 ELSE 0 END) AS auto_wins,
            SUM(CASE WHEN rule_outcome = 'LOSS' THEN 1 ELSE 0 END) AS auto_losses
          FROM trade_signals
          WHERE eod_close_price IS NOT NULL
        `).first();
      } catch (e) {
        debugErrors.push("perfStats 집계 오류: " + e.message);
      }

      const kisConfigured = Boolean(env.KIS_APP_KEY && env.KIS_APP_SECRET);

      return Response.json(
        {
          context,
          marketPreview,
          watchlist,
          signals,
          perfStats,
          tradeDate: today,
          isDst,
          isRegularOpen,
          isPremarketOpen,
          kisConfigured,
          debugErrors,
        },
        { headers: corsHeaders }
      );
    }

    // [GET] 한국투자증권(KIS) 해외주식 실시간 분봉 조회 (미설정/오류 시 Alpaca 폴백)
    if (url.pathname === "/api/kis-intraday" && request.method === "GET") {
      const ticker = (url.searchParams.get("ticker") || "").trim().toUpperCase();
      const exchange = (url.searchParams.get("exchange") || "NAS").trim().toUpperCase();
      if (!ticker || !/^[A-Z0-9.\-]{1,10}$/.test(ticker)) {
        return Response.json({ error: "유효한 티커를 입력해 주세요." }, { status: 400, headers: corsHeaders });
      }

      try {
        if (env.KIS_APP_KEY && env.KIS_APP_SECRET) {
          const kisBars = await fetchKISOverseasMinuteBars(ticker, exchange, env);
          if (kisBars && kisBars.length > 0) {
            return Response.json(
              { ticker, exchange, source: "KIS_OPEN_API", count: kisBars.length, bars: kisBars },
              { headers: corsHeaders }
            );
          }
        }

        if (env.ALPACA_API_KEY && env.ALPACA_SECRET_KEY) {
          const today = getETDateString();
          const alpacaBars = await fetchAlpacaFullDayBars(ticker, today, env);
          const normalized = (alpacaBars || []).slice(-120).map((b) => ({
            time: b.t, o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c), v: Number(b.v || 0),
          }));
          return Response.json(
            {
              ticker,
              exchange,
              source: env.KIS_APP_KEY ? "ALPACA_FALLBACK" : "ALPACA_IEX",
              note: env.KIS_APP_KEY
                ? "KIS 분봉 응답이 비어 있어 Alpaca 분봉으로 표시합니다."
                : "KIS 키 미설정으로 Alpaca 분봉을 표시합니다.",
              count: normalized.length,
              bars: normalized,
            },
            { headers: corsHeaders }
          );
        }

        return Response.json(
          { error: "우측 상단 [사용자 매뉴얼 & API 설정]에서 Alpaca 또는 KIS 키를 먼저 입력해 주세요." },
          { status: 400, headers: corsHeaders }
        );
      } catch (e) {
        return Response.json({ error: "분봉 차트 조회 오류: " + e.message }, { status: 500, headers: corsHeaders });
      }
    }

    // [GET] 승률 개선 분석 데이터 조회
    if (url.pathname === "/api/analytics" && request.method === "GET") {
      try {
        const { results: logs } = await env.DB.prepare(
          "SELECT * FROM analytics_logs ORDER BY created_at DESC LIMIT 200"
        ).all();
        const summary = buildWinRateAnalytics(logs || []);
        return Response.json({ summary, logs: (logs || []).slice(0, 50) }, { headers: corsHeaders });
      } catch (e) {
        return Response.json({ error: "승률 분석 조회 오류: " + e.message }, { status: 500, headers: corsHeaders });
      }
    }

    // [POST] 분석용 매매/신호 로그 저장
    if (url.pathname === "/api/analytics-log" && request.method === "POST") {
      try {
        const body = await request.json();
        await insertAnalyticsLog(env, {
          trade_date: body.trade_date || getETDateString(),
          kst_slot: body.kst_slot || getKSTHourString(),
          ticker: String(body.ticker || "").trim().toUpperCase(),
          entry_price: Number(body.entry_price || 0),
          sr_level: body.sr_level != null ? Number(body.sr_level) : null,
          rsi14: body.rsi14 != null ? Number(body.rsi14) : null,
          vol_ratio: body.vol_ratio != null ? Number(body.vol_ratio) : null,
          res_count: Number(body.res_count || 0),
          sup_count: Number(body.sup_count || 0),
          tp_pct: Number(body.tp_pct || 10),
          sl_pct: Number(body.sl_pct || 10),
          time_stop_mins: Number(body.time_stop_mins || 20),
          outcome: String(body.outcome || "OPEN"),
          ret_pct: body.ret_pct != null ? Number(body.ret_pct) : null,
          memo: String(body.memo || ""),
        });
        return Response.json({ ok: true }, { headers: corsHeaders });
      } catch (e) {
        return Response.json({ error: "분석 로그 저장 오류: " + e.message }, { status: 500, headers: corsHeaders });
      }
    }

    // [GET] 최근 1분봉 OHLC 이력 조회 (10,000회 시뮬레이션 입력용)
    if (url.pathname === "/api/sim-history" && request.method === "GET") {
      if (!env.ALPACA_API_KEY || !env.ALPACA_SECRET_KEY) {
        return Response.json(
          { error: "우측 상단 [사용자 매뉴얼 & API 설정]에서 Alpaca API 키를 입력해 주세요." },
          { status: 400, headers: corsHeaders }
        );
      }
      const ticker = (url.searchParams.get("ticker") || "").trim().toUpperCase();
      const days = Math.min(Math.max(Number(url.searchParams.get("days") || 7), 3), 30);
      if (!ticker || !/^[A-Z0-9.\-]{1,10}$/.test(ticker)) {
        return Response.json({ error: "유효한 티커를 입력해 주세요." }, { status: 400, headers: corsHeaders });
      }
      try {
        const hist = await fetchAlpacaIntraday1mHistory(ticker, days, env.ALPACA_API_KEY, env.ALPACA_SECRET_KEY);
        return Response.json(hist, { headers: corsHeaders });
      } catch (e) {
        return Response.json({ error: "1분봉 이력 조회 오류: " + e.message }, { status: 500, headers: corsHeaders });
      }
    }

    // [GET] 내 감시 종목 실시간 프리마켓 3저항→3지지 현황 조회 (프리마켓 분봉 부재 시 KIS 현재가 보정)
    if (url.pathname === "/api/watchlist-live" && request.method === "GET") {
      if (!env.ALPACA_API_KEY || !env.ALPACA_SECRET_KEY) {
        return Response.json(
          { error: "우측 상단 [사용자 매뉴얼 & API 설정]에서 Alpaca API 키를 입력해 주세요." },
          { status: 400, headers: corsHeaders }
        );
      }

      try {
        const today = getETDateString();
        const { results: rows } = await env.DB.prepare("SELECT ticker FROM watchlist ORDER BY added_at ASC").all();
        if (!rows.length) return Response.json({ results: [] }, { headers: corsHeaders });

        // KIS 키가 있으면 병렬 조회 전 토큰을 1회만 먼저 확보
        if (env.KIS_APP_KEY && env.KIS_APP_SECRET) {
          await getKISAccessToken(env).catch(() => null);
        }

        const context = await env.DB.prepare(
          "SELECT regime_code, qqq_above_vwap, soxx_above_vwap FROM market_context WHERE trade_date = ?"
        ).bind(today).first();
        const regimeCode = context?.regime_code || "CLOSED";

        const results = await Promise.all(
          rows.map(async ({ ticker }) => {
            const [preBars, stats, existingSig] = await Promise.all([
              fetchAlpacaPremarketBars(ticker, today, env),
              env.DB.prepare(
                "SELECT target_first_rate, stop_first_rate, sample_runs FROM timemachine_stats WHERE trade_date = ? AND ticker = ? ORDER BY rowid DESC LIMIT 1"
              ).bind(today, ticker).first(),
              env.DB.prepare(
                "SELECT id, ticker, signal_price, user_action, actual_entry_price, stop_price, target_price, slippage_pct, user_note FROM trade_signals WHERE trade_date = ? AND ticker = ? ORDER BY id DESC LIMIT 1"
              ).bind(today, ticker).first(),
            ]);

            if (!preBars.length) {
              const kisQuote = await fetchKISOverseasPrice(ticker, env).catch(() => null);
              const livePrice = kisQuote?.price ?? null;
              return {
                ticker,
                triggered: false,
                status: kisQuote
                  ? `KIS 현재가 반영 (${kisQuote.chgPct >= 0 ? "+" : ""}${kisQuote.chgPct.toFixed(1)}% · 분봉 대기)`
                  : "프리마켓(20:00 KST) 데이터 대기 중",
                price: livePrice,
                srLevel: null,
                stopPrice: livePrice ? Number((livePrice * 0.90).toFixed(4)) : null,
                targetPrice: livePrice ? Number((livePrice * 1.10).toFixed(4)) : null,
                timeStopMins: 20,
                resCount: 0, supCount: 0, rsi14: null, volRatio: null, indicatorOk: false, regimeCode,
                targetFirstRate: stats?.target_first_rate ?? 52.0,
                stopFirstRate: stats?.stop_first_rate ?? 33.0,
                sampleRuns: stats?.sample_runs ?? 10000,
                savedAction: existingSig || null,
              };
            }

            const pat = detectPremarketSRFlip(preBars, 0.01, 3, 3, 5);
            const latest = preBars[preBars.length - 1];
            const latestPrice = Number(latest.c.toFixed(4));
            const baseEntry = pat.triggered ? pat.entryPrice : latestPrice;

            return {
              ticker,
              triggered: pat.triggered,
              status: pat.triggered
                ? `3저항→3지지 반등 포착 (기준 $${pat.srLevel})`
                : (pat.srLevel ? `지지선($${pat.srLevel}) 양봉 반등 대기` : `프리마켓 패턴 탐색 중 (봉 ${preBars.length}/20+개)`),
              price: latestPrice,
              srLevel: pat.srLevel,
              entryPrice: pat.entryPrice,
              stopPrice: Number((baseEntry * 0.90).toFixed(4)),
              targetPrice: Number((baseEntry * 1.10).toFixed(4)),
              timeStopMins: 20,
              resCount: pat.resCount,
              supCount: pat.supCount,
              rsi14: pat.rsi14,
              volRatio: pat.volRatio,
              indicatorOk: pat.indicatorOk,
              regimeCode,
              targetFirstRate: stats?.target_first_rate ?? 52.0,
              stopFirstRate: stats?.stop_first_rate ?? 33.0,
              sampleRuns: stats?.sample_runs ?? 10000,
              savedAction: existingSig || null,
            };
          })
        );

        results.sort((a, b) => Number(b.triggered) - Number(a.triggered));
        return Response.json({ results }, { headers: corsHeaders });
      } catch (e) {
        return Response.json({ error: "감시 종목 조회 오류: " + e.message }, { status: 500, headers: corsHeaders });
      }
    }

    // [POST] 관심종목 카드에서 바로 체결 / 패스 기록 저장
    if (url.pathname === "/api/watchlist-action" && request.method === "POST") {
      try {
        const {
          ticker, signal_price, stop_price, target_price, regime_code,
          user_action, actual_entry_price, user_note, rsi14, vol_ratio
        } = await request.json();

        const today = getETDateString();
        let slippagePct = null;
        let entryTime = null;
        const entryNum = user_action === "EXECUTED" && actual_entry_price ? Number(actual_entry_price) : null;

        if (user_action === "EXECUTED" && entryNum && signal_price) {
          slippagePct = Number((((entryNum - signal_price) / signal_price) * 100).toFixed(3));
          entryTime = new Date().toISOString();
        }

        const existing = await env.DB.prepare(
          "SELECT id FROM trade_signals WHERE trade_date = ? AND ticker = ? ORDER BY id DESC LIMIT 1"
        ).bind(today, ticker).first();

        if (existing) {
          await env.DB.prepare(`
            UPDATE trade_signals
            SET stop_price = ?, target_price = ?, user_action = ?, actual_entry_price = ?,
                actual_entry_time = ?, slippage_pct = ?, user_note = ?
            WHERE id = ?
          `).bind(
            stop_price || 0, target_price || 0, user_action, entryNum,
            entryTime, slippagePct, user_note || "", existing.id
          ).run();
        } else {
          const ctx = await env.DB.prepare(
            "SELECT qqq_above_vwap, soxx_above_vwap FROM market_context WHERE trade_date = ?"
          ).bind(today).first();

          await env.DB.prepare(`
            INSERT INTO trade_signals (
              trade_date, ticker, rule_name, signal_time, signal_price, stop_price, target_price,
              regime_at_signal, qqq_above_vwap, soxx_above_vwap,
              user_action, actual_entry_price, actual_entry_time, slippage_pct, user_note, rule_outcome
            ) VALUES (?, ?, 'PRE_SR_FLIP', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')
          `).bind(
            today, ticker, new Date().toISOString(), signal_price || 0, stop_price || 0, target_price || 0,
            regime_code || "CLOSED", ctx?.qqq_above_vwap ?? 0, ctx?.soxx_above_vwap ?? 0,
            user_action, entryNum, entryTime, slippagePct, user_note || ""
          ).run();
        }

        if (user_action === "EXECUTED" && entryNum) {
          await insertAnalyticsLog(env, {
            trade_date: today, kst_slot: getKSTHourString(), ticker,
            entry_price: entryNum, sr_level: Number(signal_price || entryNum),
            rsi14: rsi14 != null ? Number(rsi14) : null, vol_ratio: vol_ratio != null ? Number(vol_ratio) : null,
            res_count: 3, sup_count: 3, tp_pct: 10, sl_pct: 10, time_stop_mins: 20,
            outcome: "EXECUTED", ret_pct: null, memo: user_note || "체결 기록",
          });
        }

        return Response.json({ ok: true, slippage_pct: slippagePct }, { headers: corsHeaders });
      } catch (e) {
        return Response.json({ error: "체결 저장 오류: " + e.message }, { status: 500, headers: corsHeaders });
      }
    }

    // [POST] 1만 회 재생 목표/손절 확률 설정 저장/동기화
    if (url.pathname === "/api/sim-stats" && request.method === "POST") {
      const { ticker, target_first_rate, stop_first_rate, sample_runs } = await request.json();
      const target = Number(target_first_rate);
      const stop = Number(stop_first_rate);
      const runs = Math.max(1, Number(sample_runs || 10000));
      if (!ticker || isNaN(target) || isNaN(stop) || target < 0 || stop < 0 || target + stop > 100) {
        return Response.json({ error: "목표(%)와 손절(%)의 합은 0~100 사이여야 합니다." }, { status: 400, headers: corsHeaders });
      }
      const today = getETDateString();
      const eod = Number((100 - target - stop).toFixed(1));

      await env.DB.prepare(`
        INSERT INTO timemachine_stats (trade_date, ticker, rule_name, target_first_rate, stop_first_rate, eod_open_rate, sample_runs)
        VALUES (?, ?, 'PRE_SR_FLIP', ?, ?, ?, ?)
        ON CONFLICT(trade_date, ticker, rule_name) DO UPDATE SET
          target_first_rate = excluded.target_first_rate,
          stop_first_rate = excluded.stop_first_rate,
          eod_open_rate = excluded.eod_open_rate,
          sample_runs = excluded.sample_runs
      `).bind(today, ticker, target, stop, eod, runs).run();

      return Response.json({ ok: true, target_first_rate: target, stop_first_rate: stop, eod_open_rate: eod, sample_runs: runs }, { headers: corsHeaders });
    }

    // [POST] 감시 종목 추가
    if (url.pathname === "/api/watchlist" && request.method === "POST") {
      const { ticker } = await request.json();
      const cleanTicker = (ticker || "").trim().toUpperCase();
      if (!cleanTicker) return Response.json({ error: "티커를 입력하세요" }, { status: 400, headers: corsHeaders });

      await env.DB.prepare("INSERT OR IGNORE INTO watchlist (ticker) VALUES (?)").bind(cleanTicker).run();
      const today = getETDateString();
      await env.DB.prepare(`
        INSERT OR IGNORE INTO timemachine_stats (trade_date, ticker, rule_name, target_first_rate, stop_first_rate, eod_open_rate, sample_runs)
        VALUES (?, ?, 'PRE_SR_FLIP', 52.0, 33.0, 15.0, 10000)
      `).bind(today, cleanTicker).run();

      return Response.json({ ok: true, ticker: cleanTicker }, { headers: corsHeaders });
    }

    // [DELETE] 감시 종목 삭제
    if (url.pathname === "/api/watchlist" && request.method === "DELETE") {
      const ticker = (url.searchParams.get("ticker") || "").trim().toUpperCase();
      await env.DB.prepare("DELETE FROM watchlist WHERE ticker = ?").bind(ticker).run();
      return Response.json({ ok: true }, { headers: corsHeaders });
    }

    // [POST] 사용자 체결/패스 기록 저장 및 수정·초기화
    if (url.pathname === "/api/action" && request.method === "POST") {
      try {
        const { id, user_action, actual_entry_price, stop_price, target_price, user_note } = await request.json();
        const allowedActions = ["EXECUTED", "SKIPPED", "PENDING"];
        if (!allowedActions.includes(user_action)) {
          return Response.json({ error: "유효하지 않은 상태 값입니다." }, { status: 400, headers: corsHeaders });
        }
        const row = await env.DB.prepare("SELECT signal_price, stop_price, target_price FROM trade_signals WHERE id = ?").bind(id).first();
        if (!row) return Response.json({ error: "Signal not found" }, { status: 404, headers: corsHeaders });

        let entryPrice = null, slippagePct = null, entryTime = null, noteVal = user_note ?? "";
        if (user_action === "EXECUTED") {
          const parsedEntry = Number(actual_entry_price);
          if (!parsedEntry || Number.isNaN(parsedEntry)) {
            return Response.json({ error: "체결 완료 상태에서는 실제 체결가($)가 필요합니다." }, { status: 400, headers: corsHeaders });
          }
          entryPrice = parsedEntry;
          if (row.signal_price && Number(row.signal_price) > 0) {
            slippagePct = Number((((entryPrice - row.signal_price) / row.signal_price) * 100).toFixed(3));
          }
          entryTime = new Date().toISOString();
        } else if (user_action === "PENDING") {
          noteVal = "";
        }

        const nextStop = stop_price !== undefined && stop_price !== null && stop_price !== "" && !Number.isNaN(Number(stop_price)) ? Number(stop_price) : row.stop_price;
        const nextTarget = target_price !== undefined && target_price !== null && target_price !== "" && !Number.isNaN(Number(target_price)) ? Number(target_price) : row.target_price;

        await env.DB.prepare(`
          UPDATE trade_signals
          SET user_action = ?, actual_entry_price = ?, actual_entry_time = ?,
              slippage_pct = ?, stop_price = ?, target_price = ?, user_note = ?
          WHERE id = ?
        `).bind(user_action, entryPrice, entryTime, slippagePct, nextStop, nextTarget, noteVal, id).run();

        return Response.json({ ok: true, slippage_pct: slippagePct }, { headers: corsHeaders });
      } catch (e) {
        return Response.json({ error: "기록 수정 오류: " + e.message }, { status: 500, headers: corsHeaders });
      }
    }

    // [DELETE] 실시간 돌파 신호 개별 삭제
    if (url.pathname === "/api/signal" && request.method === "DELETE") {
      try {
        const id = Number(url.searchParams.get("id"));
        if (!id || Number.isNaN(id)) return Response.json({ error: "유효한 신호 ID가 필요합니다." }, { status: 400, headers: corsHeaders });
        await env.DB.prepare("DELETE FROM trade_signals WHERE id = ?").bind(id).run();
        return Response.json({ ok: true, id }, { headers: corsHeaders });
      } catch (e) {
        return Response.json({ error: "신호 삭제 오류: " + e.message }, { status: 500, headers: corsHeaders });
      }
    }

    // [POST] 프리마켓 소형·동전주 급등 종목 스캔 (KIS 현재가 보정 포함)
    if (url.pathname === "/api/auto-scan" && request.method === "POST") {
      const apiKey = env.ALPACA_API_KEY;
      const apiSecret = env.ALPACA_SECRET_KEY;
      if (!apiKey || !apiSecret) {
        return Response.json(
          { error: "우측 상단 [사용자 매뉴얼 & API 설정]에서 Alpaca API 키를 먼저 입력해 주세요." },
          { status: 400, headers: corsHeaders }
        );
      }

      const headers = { "APCA-API-KEY-ID": apiKey, "APCA-API-SECRET-KEY": apiSecret };
      const today = getETDateString();

      try {
        // KIS 키가 있으면 병렬 조회 전 토큰을 1회만 먼저 확보 (중복 토큰 발급 방지)
        if (env.KIS_APP_KEY && env.KIS_APP_SECRET) {
          await getKISAccessToken(env).catch(() => null);
        }

        const [activeRes, moverRes] = await Promise.all([
          fetch("https://data.alpaca.markets/v1beta1/screener/stocks/most-actives?by=trades&top=50", { headers }),
          fetch("https://data.alpaca.markets/v1beta1/screener/stocks/movers?top=50", { headers }),
        ]);

        const activeData = activeRes.ok ? await activeRes.json() : { most_actives: [] };
        const moverData = moverRes.ok ? await moverRes.json() : { gainers: [] };

        const tickerMap = new Map();
        for (const item of (moverData.gainers || [])) {
          if (/^[A-Z]{1,5}$/.test(item.symbol)) {
            const p = Number(item.price || 0);
            const pct = Number(item.percent_change || 0);
            if (p > 0 && p <= 15) {
              tickerMap.set(item.symbol, { tag: `급등 +${pct.toFixed(1)}%`, chgPct: pct, snapPrice: p });
            }
          }
        }
        for (const item of (activeData.most_actives || [])) {
          if (/^[A-Z]{1,5}$/.test(item.symbol) && !tickerMap.has(item.symbol)) {
            tickerMap.set(item.symbol, { tag: "체결 상위", chgPct: 0, snapPrice: null });
          }
        }

        const targets = Array.from(tickerMap.entries()).slice(0, 30);

        const rawResults = await Promise.all(
          targets.map(async ([ticker, meta]) => {
            const preBars = await fetchAlpacaPremarketBars(ticker, today, env);

            if (!preBars.length) {
              const kisQuote = await fetchKISOverseasPrice(ticker, env).catch(() => null);
              const livePrice = kisQuote?.price || meta.snapPrice;
              const livePct = kisQuote ? kisQuote.chgPct : meta.chgPct;
              if (livePrice && livePrice <= 15) {
                const p = Number(livePrice.toFixed(4));
                const sign = livePct >= 0 ? "+" : "";
                return {
                  ticker,
                  tag: kisQuote ? `현재 ${sign}${livePct.toFixed(1)}%` : `${meta.tag} (전일)`,
                  triggered: false,
                  status: kisQuote ? "KIS 현재가 반영 (프리마켓 분봉 대기)" : "급등 후보 (전일 종가 기준)",
                  price: p, srLevel: null, entryPrice: null,
                  stopPrice: Number((p * 0.90).toFixed(4)), targetPrice: Number((p * 1.10).toFixed(4)),
                  timeStopMins: 20, resCount: 0, supCount: 0, barCount: 0,
                  rsi14: null, volRatio: null, indicatorOk: false, preVol: 0, preDollarVol: 0, chgPct: livePct,
                };
              }
              return null;
            }

            const latest = preBars[preBars.length - 1];
            const latestPrice = Number(latest.c.toFixed(4));
            if (latestPrice > 15) return null;

            const preVol = preBars.reduce((acc, b) => acc + Number(b.v || 0), 0);
            const preDollarVol = preBars.reduce((acc, b) => acc + Number(b.c || 0) * Number(b.v || 0), 0);
            const pat = detectPremarketSRFlip(preBars, 0.01, 3, 3, 5);
            const baseEntry = pat.triggered ? pat.entryPrice : latestPrice;

            return {
              ticker, tag: meta.tag, triggered: pat.triggered,
              status: pat.triggered
                ? "3저항→3지지 반등 포착"
                : (pat.srLevel ? "지지선 반등 대기" : (preBars.length < 20 ? `급등 후보 (봉 ${preBars.length}/20개)` : `프리마켓 탐색 중 (봉 ${preBars.length}개)`)),
              price: latestPrice, srLevel: pat.srLevel, entryPrice: pat.entryPrice,
              stopPrice: Number((baseEntry * 0.90).toFixed(4)), targetPrice: Number((baseEntry * 1.10).toFixed(4)),
              timeStopMins: 20, resCount: pat.resCount, supCount: pat.supCount, barCount: preBars.length,
              rsi14: pat.rsi14, volRatio: pat.volRatio, indicatorOk: pat.indicatorOk,
              preVol: Math.round(preVol), preDollarVol: Math.round(preDollarVol), chgPct: meta.chgPct,
            };
          })
        );

        const results = rawResults
          .filter(Boolean)
          .sort((a, b) => {
            if (Number(b.triggered) !== Number(a.triggered)) return Number(b.triggered) - Number(a.triggered);
            if (Number(b.indicatorOk) !== Number(a.indicatorOk)) return Number(b.indicatorOk) - Number(a.indicatorOk);
            if ((b.chgPct || 0) !== (a.chgPct || 0)) return (b.chgPct || 0) - (a.chgPct || 0);
            return b.preDollarVol - a.preDollarVol;
          })
          .slice(0, 15);

        return Response.json({ tradeDate: today, results }, { headers: corsHeaders });
      } catch (e) {
        return Response.json({ error: "프리마켓 스캔 중 오류 발생: " + e.message }, { status: 500, headers: corsHeaders });
      }
    }

    // [POST] 수동 마감 승패 + 시간대별 수익률 판정
    if (url.pathname === "/api/evaluate-eod" && request.method === "POST") {
      const today = getETDateString();
      const count = await evaluateEndOfDayOutcomes(today, env);
      await syncTimemachineStatsFromHistory(today, env);
      return Response.json({ ok: true, evaluated: count }, { headers: corsHeaders });
    }

    // [GET] 전체 누적 매매 데이터 CSV 다운로드
    if (url.pathname === "/api/export.csv" && request.method === "GET") {
      const { results: rows } = await env.DB.prepare(`
        SELECT
          s.trade_date, s.ticker, s.rule_name, s.signal_time,
          s.signal_price, s.stop_price, s.target_price,
          s.regime_at_signal, s.qqq_above_vwap, s.soxx_above_vwap,
          m.nq_futures_pct, m.es_futures_pct, m.vix_price,
          t.target_first_rate, t.stop_first_rate,
          s.user_action, s.actual_entry_price, s.slippage_pct, s.user_note,
          s.rule_outcome, s.eod_close_price, s.rule_return_pct,
          s.ret_15m, s.ret_30m, s.ret_60m, s.ret_120m, s.peak_pct, s.peak_mins
        FROM trade_signals s
        LEFT JOIN market_context m ON s.trade_date = m.trade_date
        LEFT JOIN timemachine_stats t
          ON s.trade_date = t.trade_date AND s.ticker = t.ticker AND s.rule_name = t.rule_name
        ORDER BY s.trade_date DESC, s.signal_time DESC
      `).all();

      const headers = [
        "trade_date", "ticker", "rule_name", "signal_time", "signal_price", "stop_price", "target_price",
        "regime_at_signal", "qqq_above_vwap", "soxx_above_vwap", "nq_futures_pct", "es_futures_pct", "vix_price",
        "sim_target_rate", "sim_stop_rate", "user_action", "actual_entry_price", "slippage_pct", "user_note",
        "rule_outcome", "eod_close_price", "rule_return_pct", "ret_15m", "ret_30m", "ret_60m", "ret_120m", "peak_pct", "peak_mins"
      ];
      const escapeCsv = (val) => {
        if (val === null || val === undefined) return "";
        const str = String(val);
        return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
      };
      const csvLines = [headers.join(",")];
      for (const r of rows) {
        csvLines.push([
          r.trade_date, r.ticker, r.rule_name, r.signal_time, r.signal_price, r.stop_price, r.target_price,
          r.regime_at_signal, r.qqq_above_vwap, r.soxx_above_vwap, r.nq_futures_pct, r.es_futures_pct, r.vix_price,
          r.target_first_rate, r.stop_first_rate, r.user_action, r.actual_entry_price, r.slippage_pct, r.user_note,
          r.rule_outcome, r.eod_close_price, r.rule_return_pct, r.ret_15m, r.ret_30m, r.ret_60m, r.ret_120m, r.peak_pct, r.peak_mins
        ].map(escapeCsv).join(","));
      }
      const today = getETDateString();
      return new Response("\uFEFF" + csvLines.join("\n"), {
        headers: {
          ...corsHeaders,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="premarket_scalping_${today}.csv"`,
        },
      });
    }

    return new Response("Not Found", { status: 404, headers: corsHeaders });
  },

  async scheduled(event, env, ctx) {
    await ensureAllTables(env);
    const today = getETDateString();
    const mins = getETMinutes();

    if (mins >= 965 && mins <= 1320) {
      const hasUnsettled = await env.DB.prepare(
        "SELECT 1 FROM trade_signals WHERE trade_date = ? AND (rule_outcome = 'OPEN' OR rule_outcome IS NULL OR eod_close_price IS NULL OR ret_15m IS NULL) LIMIT 1"
      ).bind(today).first();

      if (hasUnsettled || (mins >= 965 && mins <= 975)) {
        await evaluateEndOfDayOutcomes(today, env);
        await syncTimemachineStatsFromHistory(today, env);
      }
      return;
    }

    if (mins >= 360 && mins <= 565) {
      const { results: rows } = await env.DB.prepare("SELECT ticker FROM watchlist").all();
      const watchlist = (rows || []).map((r) => r.ticker);

      for (const ticker of watchlist) {
        const preBars = await fetchAlpacaPremarketBars(ticker, today, env);
        if (!preBars.length) continue;

        const pat = detectPremarketSRFlip(preBars, 0.01, 3, 3, 5);
        if (!pat.triggered || !pat.entryPrice) continue;

        const exists = await env.DB.prepare(
          "SELECT id FROM trade_signals WHERE trade_date = ? AND ticker = ? AND rule_name = 'PRE_SR_FLIP'"
        ).bind(today, ticker).first();
        if (exists) continue;

        const stopPrice = Number((pat.entryPrice * 0.90).toFixed(4));
        const targetPrice = Number((pat.entryPrice * 1.10).toFixed(4));

        await env.DB.prepare(`
          INSERT INTO trade_signals (trade_date, ticker, rule_name, signal_time, signal_price, stop_price, target_price, regime_at_signal, qqq_above_vwap, soxx_above_vwap)
          VALUES (?, ?, 'PRE_SR_FLIP', ?, ?, ?, ?, 'PREMARKET', 0, 0)
        `).bind(today, ticker, new Date().toISOString(), pat.entryPrice, stopPrice, targetPrice).run();

        await insertAnalyticsLog(env, {
          trade_date: today, kst_slot: getKSTHourString(), ticker,
          entry_price: pat.entryPrice, sr_level: pat.srLevel, rsi14: pat.rsi14, vol_ratio: pat.volRatio,
          res_count: pat.resCount, sup_count: pat.supCount, tp_pct: 10, sl_pct: 10, time_stop_mins: 20,
          outcome: "SIGNAL", ret_pct: null, memo: "프리마켓 자동 포착",
        });

        await sendTelegramPremarketAlert(env, ticker, pat, stopPrice, targetPrice);
      }
      return;
    }

    if (mins >= 570 && mins <= 960) {
      const [qqq, spy, soxx, vixy, futuresPct] = await Promise.all([
        fetchIntradayVWAP("QQQ", today, env),
        fetchIntradayVWAP("SPY", today, env),
        fetchIntradayVWAP("SOXX", today, env),
        fetchIntradayVWAP("VIXY", today, env),
        fetchKISNQESFuturesPct(env),
      ]);

      const regime = evaluateMarketRegime(qqq, spy, soxx, vixy);
      const nqVal = futuresPct.nqPct ?? (qqq.price > 0 ? qqq.changePct : null);
      const esVal = futuresPct.esPct ?? (spy.price > 0 ? spy.changePct : null);

      await env.DB.prepare(`
        INSERT INTO market_context (
          trade_date, regime_code, regime_label_kr,
          qqq_above_vwap, spy_above_vwap, soxx_above_vwap,
          nq_futures_pct, es_futures_pct, vix_price, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(trade_date) DO UPDATE SET
          regime_code = excluded.regime_code,
          regime_label_kr = excluded.regime_label_kr,
          qqq_above_vwap = excluded.qqq_above_vwap,
          spy_above_vwap = excluded.spy_above_vwap,
          soxx_above_vwap = excluded.soxx_above_vwap,
          nq_futures_pct = COALESCE(excluded.nq_futures_pct, market_context.nq_futures_pct),
          es_futures_pct = COALESCE(excluded.es_futures_pct, market_context.es_futures_pct),
          vix_price = excluded.vix_price,
          updated_at = CURRENT_TIMESTAMP
      `).bind(
        today, regime.code, regime.labelKr,
        qqq.aboveVwap ? 1 : 0, spy.aboveVwap ? 1 : 0, soxx.aboveVwap ? 1 : 0,
        nqVal, esVal, vixy.price
      ).run();
    }
  },
};

function applyUserEnv(request, env) {
  const h = request.headers;
  return {
    ...env,
    ALPACA_API_KEY: h.get("X-Alpaca-Key")?.trim() || env.ALPACA_API_KEY,
    ALPACA_SECRET_KEY: h.get("X-Alpaca-Secret")?.trim() || env.ALPACA_SECRET_KEY,
    KIS_APP_KEY: h.get("X-Kis-Key")?.trim() || env.KIS_APP_KEY,
    KIS_APP_SECRET: h.get("X-Kis-Secret")?.trim() || env.KIS_APP_SECRET,
    KIS_NQ_SYMBOL: h.get("X-Kis-Nq")?.trim() || env.KIS_NQ_SYMBOL,
    KIS_ES_SYMBOL: h.get("X-Kis-Es")?.trim() || env.KIS_ES_SYMBOL,
    TELEGRAM_BOT_TOKEN: h.get("X-Tg-Token")?.trim() || env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_CHAT_ID: h.get("X-Tg-Chat-Id")?.trim() || env.TELEGRAM_CHAT_ID,
  };
}

async function ensureAllTables(env) {
  if (!env.DB) return;
  try {
    await env.DB.batch([
      env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS kv_cache (
          cache_key TEXT PRIMARY KEY,
          cache_value TEXT,
          expires_at INTEGER
        )
      `),
      env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS market_context (
          trade_date TEXT PRIMARY KEY, regime_code TEXT, regime_label_kr TEXT,
          qqq_above_vwap INTEGER DEFAULT 0, spy_above_vwap INTEGER DEFAULT 0, soxx_above_vwap INTEGER DEFAULT 0,
          nq_futures_pct REAL, es_futures_pct REAL, vix_price REAL, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
      `),
      env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS watchlist (
          ticker TEXT PRIMARY KEY, added_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
      `),
      env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS trade_signals (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          trade_date TEXT, ticker TEXT, rule_name TEXT, signal_time TEXT,
          signal_price REAL, stop_price REAL, target_price REAL,
          regime_at_signal TEXT, qqq_above_vwap INTEGER DEFAULT 0, soxx_above_vwap INTEGER DEFAULT 0,
          user_action TEXT DEFAULT 'PENDING', actual_entry_price REAL, actual_entry_time TEXT,
          slippage_pct REAL, user_note TEXT DEFAULT '', rule_outcome TEXT DEFAULT 'OPEN',
          eod_close_price REAL, rule_return_pct REAL,
          ret_15m REAL, ret_30m REAL, ret_60m REAL, ret_120m REAL, peak_pct REAL, peak_mins INTEGER
        )
      `),
      env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS timemachine_stats (
          trade_date TEXT, ticker TEXT, rule_name TEXT,
          target_first_rate REAL, stop_first_rate REAL, eod_open_rate REAL, sample_runs INTEGER,
          PRIMARY KEY (trade_date, ticker, rule_name)
        )
      `),
      env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS analytics_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          trade_date TEXT, kst_slot TEXT, ticker TEXT, entry_price REAL, sr_level REAL,
          rsi14 REAL, vol_ratio REAL, res_count INTEGER, sup_count INTEGER,
          tp_pct REAL, sl_pct REAL, time_stop_mins INTEGER, outcome TEXT, ret_pct REAL, memo TEXT,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
      `),
    ]);
  } catch (_) {}
}

function guessCMEQuarterlyCode(prefix) {
  const now = new Date();
  const yr = now.getUTCFullYear() % 10;
  const m = now.getUTCMonth() + 1;
  let code = "H", yDigit = yr;
  if (m <= 3) code = "H";
  else if (m <= 6) code = "M";
  else if (m <= 9) code = "U";
  else code = "Z";
  if (m > 11) yDigit = (yr + 1) % 10;
  return `${prefix}${code}${yDigit}`;
}

async function getKISAccessToken(env) {
  const now = Date.now();
  if (env.KIS_ACCESS_TOKEN) return env.KIS_ACCESS_TOKEN.trim();

  const appKey = (env.KIS_APP_KEY || "").trim();
  const appSecret = (env.KIS_APP_SECRET || "").trim();
  const cacheKey = `kis_token_${appKey.slice(0, 12)}`;

  // 1) 메모리 캐시 확인
  if (_kisTokenCache.token && _kisTokenCache.key === cacheKey && now < _kisTokenCache.expiresAt - 60000) {
    return _kisTokenCache.token;
  }

  // 2) D1 DB 캐시 확인 (워커 재시작 시에도 재발급 방지)
  if (env.DB) {
    try {
      const row = await env.DB.prepare(
        "SELECT cache_value, expires_at FROM kv_cache WHERE cache_key = ?"
      ).bind(cacheKey).first();
      if (row && row.cache_value && Number(row.expires_at) > now + 60000) {
        _kisTokenCache = { key: cacheKey, token: row.cache_value, expiresAt: Number(row.expires_at) };
        return row.cache_value;
      }
    } catch (_) {}
  }

  // 3) 만료되었을 때만 1회 신규 발급
  const baseUrl = (env.KIS_BASE_URL || "https://openapi.koreainvestment.com:9443").replace(/\/+$/, "");
  const resp = await fetch(`${baseUrl}/oauth2/tokenP`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", appkey: appKey, appsecret: appSecret }),
  });
  if (!resp.ok) throw new Error(`KIS 토큰 발급 실패 HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data.access_token) throw new Error("KIS access_token 누락");

  const expiresAt = now + Math.min(Number(data.expires_in || 72000), 72000) * 1000; // 최대 20시간 캐시
  _kisTokenCache = { key: cacheKey, token: data.access_token, expiresAt };

  if (env.DB) {
    try {
      await env.DB.prepare(
        "INSERT OR REPLACE INTO kv_cache (cache_key, cache_value, expires_at) VALUES (?, ?, ?)"
      ).bind(cacheKey, data.access_token, expiresAt).run();
    } catch (_) {}
  }
  return data.access_token;
}

async function fetchKISFutureQuotePct(symbol, env) {
  if (!env.KIS_APP_KEY || !env.KIS_APP_SECRET || !symbol) return null;
  const token = await getKISAccessToken(env);
  const baseUrl = (env.KIS_BASE_URL || "https://openapi.koreainvestment.com:9443").replace(/\/+$/, "");
  const resp = await fetch(`${baseUrl}/uapi/overseas-futureoption/v1/quotations/inquire-price?SRS_CD=${encodeURIComponent(symbol)}`, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
      appkey: env.KIS_APP_KEY.trim(),
      appsecret: env.KIS_APP_SECRET.trim(),
      tr_id: "HHDFC55010000",
      custtype: "P",
    },
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  const cand = Array.isArray(data.output1) ? data.output1[0] : (data.output1 || (Array.isArray(data.output) ? data.output[0] : data.output) || (Array.isArray(data.output2) ? data.output2[0] : data.output2) || {});
  const rawPct = cand.prdy_ctrt ?? cand.rate ?? cand.diff_rate ?? cand.fluct_rt ?? null;
  if (rawPct === null || rawPct === undefined || rawPct === "") return null;
  const num = Number(String(rawPct).replace("%", "").trim());
  return Number.isNaN(num) ? null : Number(num.toFixed(2));
}

async function fetchKISNQESFuturesPct(env) {
  if (!env.KIS_APP_KEY || !env.KIS_APP_SECRET) return { nqPct: null, esPct: null };
  // 동시 호출 전 토큰을 1회만 먼저 확보
  await getKISAccessToken(env).catch(() => null);
  const nqSym = (env.KIS_NQ_SYMBOL || "").trim().toUpperCase() || guessCMEQuarterlyCode("NQ");
  const esSym = (env.KIS_ES_SYMBOL || "").trim().toUpperCase() || guessCMEQuarterlyCode("ES");
  const [nqPct, esPct] = await Promise.all([
    fetchKISFutureQuotePct(nqSym, env).catch(() => null),
    fetchKISFutureQuotePct(esSym, env).catch(() => null),
  ]);
  return { nqPct, esPct };
}

// KIS 해외주식 실시간 현재가 조회 (프리마켓 분봉 누락 시 현재가 보정용)
async function fetchKISOverseasPrice(ticker, env) {
  if (!env.KIS_APP_KEY || !env.KIS_APP_SECRET) return null;
  const token = await getKISAccessToken(env);
  const baseUrl = (env.KIS_BASE_URL || "https://openapi.koreainvestment.com:9443").replace(/\/+$/, "");

  for (const excd of ["NAS", "NYS", "AMS"]) {
    const resp = await fetch(
      `${baseUrl}/uapi/overseas-price/v1/quotations/price?AUTH=&EXCD=${excd}&SYMB=${encodeURIComponent(ticker)}`,
      {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          authorization: `Bearer ${token}`,
          appkey: env.KIS_APP_KEY.trim(),
          appsecret: env.KIS_APP_SECRET.trim(),
          tr_id: "HHDFS00000300",
          custtype: "P",
        },
      }
    );
    if (!resp.ok) continue;
    const data = await resp.json();
    const out = data.output || {};
    const last = Number(out.last || 0);
    if (last > 0) {
      return {
        price: Number(last.toFixed(4)),
        chgPct: Number(out.rate || 0),
        exchange: excd,
      };
    }
  }
  return null;
}

async function fetchKISOverseasMinuteBars(ticker, exchange, env) {
  const token = await getKISAccessToken(env);
  const baseUrl = (env.KIS_BASE_URL || "https://openapi.koreainvestment.com:9443").replace(/\/+$/, "");
  const qs = new URLSearchParams({
    AUTH: "", EXCD: exchange || "NAS", SYMB: ticker, NMIN: "1", PINC: "1", NEXT: "", NREC: "120", FILL: "",
  });
  const resp = await fetch(`${baseUrl}/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice?${qs.toString()}`, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
      appkey: env.KIS_APP_KEY.trim(),
      appsecret: env.KIS_APP_SECRET.trim(),
      tr_id: "HHDFS76950200",
      custtype: "P",
    },
  });
  if (!resp.ok) throw new Error(`KIS 분봉 조회 실패 HTTP ${resp.status}`);
  const data = await resp.json();
  const rows = data.output2 || data.output || [];
  if (!Array.isArray(rows) || !rows.length) return [];

  return rows.map((r) => {
    const hm = String(r.xhms ?? r.khms ?? r.time ?? "");
    const ymd = String(r.xymd ?? r.kymd ?? "");
    return {
      time: hm.length >= 4 ? `${hm.slice(0, 2)}:${hm.slice(2, 4)}` : (ymd || ""),
      o: Number(r.open ?? r.o ?? 0), h: Number(r.high ?? r.h ?? 0),
      l: Number(r.low ?? r.l ?? 0), c: Number(r.last ?? r.close ?? r.c ?? 0), v: Number(r.tvol ?? r.v ?? 0),
    };
  }).filter((b) => b.c > 0 && b.h > 0 && b.l > 0).reverse();
}

async function insertAnalyticsLog(env, row) {
  try {
    await env.DB.prepare(`
      INSERT INTO analytics_logs (
        trade_date, kst_slot, ticker, entry_price, sr_level, rsi14, vol_ratio,
        res_count, sup_count, tp_pct, sl_pct, time_stop_mins, outcome, ret_pct, memo
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      row.trade_date, row.kst_slot, row.ticker, row.entry_price, row.sr_level,
      row.rsi14, row.vol_ratio, row.res_count, row.sup_count,
      row.tp_pct, row.sl_pct, row.time_stop_mins, row.outcome, row.ret_pct, row.memo
    ).run();
  } catch (_) {}
}

function buildWinRateAnalytics(logs) {
  const closed = logs.filter((r) => r.ret_pct !== null && r.ret_pct !== undefined && !Number.isNaN(Number(r.ret_pct)));
  const wins = closed.filter((r) => Number(r.ret_pct) > 0);
  const overallWinRate = closed.length ? Number(((wins.length / closed.length) * 100).toFixed(1)) : null;
  const overallAvgRet = closed.length ? Number((closed.reduce((acc, r) => acc + Number(r.ret_pct), 0) / closed.length).toFixed(2)) : null;

  const rsiBuckets = [
    { label: "RSI 15~35", test: (v) => v >= 15 && v < 35, items: [] },
    { label: "RSI 35~45", test: (v) => v >= 35 && v < 45, items: [] },
    { label: "RSI 45~55", test: (v) => v >= 45 && v <= 55, items: [] },
  ];
  const volBuckets = [
    { label: "거래량 < 0.7배", test: (v) => v < 0.7, items: [] },
    { label: "거래량 0.7~1.0배", test: (v) => v >= 0.7 && v < 1.0, items: [] },
    { label: "거래량 ≥ 1.0배", test: (v) => v >= 1.0, items: [] },
  ];
  for (const r of closed) {
    if (r.rsi14 != null) { const b = rsiBuckets.find((x) => x.test(Number(r.rsi14))); if (b) b.items.push(r); }
    if (r.vol_ratio != null) { const b = volBuckets.find((x) => x.test(Number(r.vol_ratio))); if (b) b.items.push(r); }
  }
  const fmtBucket = (b) => {
    if (!b.items.length) return { label: b.label, count: 0, winRate: null, avgRet: null };
    const w = b.items.filter((x) => Number(x.ret_pct) > 0).length;
    const avg = b.items.reduce((acc, x) => acc + Number(x.ret_pct), 0) / b.items.length;
    return { label: b.label, count: b.items.length, winRate: Number(((w / b.items.length) * 100).toFixed(1)), avgRet: Number(avg.toFixed(2)) };
  };
  return {
    totalLogs: logs.length, closedCount: closed.length, winCount: wins.length,
    overallWinRate, overallAvgRet, byRsi: rsiBuckets.map(fmtBucket), byVol: volBuckets.map(fmtBucket),
  };
}

function detectPremarketSRFlip(bars, tolPct = 0.01, minRes = 3, minSup = 3, bounceWait = 5) {
  const n = bars.length;
  const rsi14 = calcLatestRSI(bars, 14);
  const volRatio = calcLatestVolRatio(bars, 20);
  const indicatorOk = (rsi14 !== null && rsi14 >= 15 && rsi14 <= 55) && (volRatio !== null && volRatio >= 0.7);

  if (n < Math.max(20, minRes + minSup)) {
    return { triggered: false, srLevel: null, entryPrice: null, resCount: 0, supCount: 0, rsi14, volRatio, indicatorOk };
  }

  const opens = bars.map((b) => Number(b.o));
  const highs = bars.map((b) => Number(b.h));
  const lows = bars.map((b) => Number(b.l));
  const closes = bars.map((b) => Number(b.c));

  const candSet = new Set();
  for (const h of highs) if (h > 0) candSet.add(Number(h.toFixed(4)));

  let bestTrigger = null, bestWaiting = null;
  for (const L of candSet) {
    const tol = L * tolPct, upper = L + tol, lower = L - tol;
    const resIdx = [];
    for (let i = 0; i < n; i++) if (highs[i] >= lower && highs[i] <= upper && closes[i] <= upper) resIdx.push(i);
    if (resIdx.length < minRes) continue;

    const thirdResPos = resIdx[minRes - 1];
    const supIdx = [];
    for (let i = thirdResPos + 1; i < n; i++) if (lows[i] >= lower && lows[i] <= upper && closes[i] >= lower) supIdx.push(i);
    if (supIdx.length < minSup) continue;

    const thirdSupPos = supIdx[minSup - 1];
    const endSearch = Math.min(n - 1, thirdSupPos + bounceWait);
    let entryPos = -1, broken = false;
    for (let pos = thirdSupPos; pos <= endSearch; pos++) {
      if (closes[pos] < lower) { broken = true; break; }
      if (closes[pos] > opens[pos] && closes[pos] >= L) { entryPos = pos; break; }
    }

    if (entryPos !== -1) {
      if (!bestTrigger || entryPos > bestTrigger.entryPos) {
        const entrySlice = bars.slice(0, entryPos + 1);
        const eRsi = calcLatestRSI(entrySlice, 14);
        const eVol = calcLatestVolRatio(entrySlice, 20);
        bestTrigger = {
          triggered: true, entryPos, srLevel: Number(L.toFixed(4)), entryPrice: Number(closes[entryPos].toFixed(4)),
          resCount: resIdx.filter((i) => i <= thirdResPos).length, supCount: supIdx.filter((i) => i <= entryPos).length,
          rsi14: eRsi, volRatio: eVol, indicatorOk: (eRsi !== null && eRsi >= 15 && eRsi <= 55) && (eVol !== null && eVol >= 0.7),
        };
      }
    } else if (!broken && (!bestWaiting || thirdSupPos > bestWaiting.thirdSupPos)) {
      bestWaiting = {
        triggered: false, thirdSupPos, srLevel: Number(L.toFixed(4)), entryPrice: null,
        resCount: resIdx.length, supCount: supIdx.length, rsi14, volRatio, indicatorOk,
      };
    }
  }
  return bestTrigger || bestWaiting || { triggered: false, srLevel: null, entryPrice: null, resCount: 0, supCount: 0, rsi14, volRatio, indicatorOk };
}

function calcLatestRSI(bars, period = 14) {
  if (!bars || bars.length < period + 1) return null;
  const slice = bars.slice(-(period + 1));
  let gains = 0, losses = 0;
  for (let i = 1; i < slice.length; i++) {
    const diff = Number(slice[i].c) - Number(slice[i - 1].c);
    if (diff > 0) gains += diff; else losses -= diff;
  }
  const avgGain = gains / period, avgLoss = losses / period;
  if (avgLoss === 0) return avgGain === 0 ? 50.0 : 100.0;
  return Number((100 - 100 / (1 + avgGain / avgLoss)).toFixed(1));
}

function calcLatestVolRatio(bars, period = 20) {
  if (!bars || bars.length < 4) return null;
  const slice = bars.slice(-period);
  const avgVol = slice.reduce((acc, b) => acc + Number(b.v || 0), 0) / slice.length;
  if (avgVol <= 0) return null;
  return Number((Number(bars[bars.length - 1].v || 0) / avgVol).toFixed(2));
}

async function fetchAlpacaIntraday1mHistory(ticker, calendarDays, apiKey, apiSecret) {
  const fetchRange = async (daysBack) => {
    const endDate = new Date();
    const startDate = new Date(endDate.getTime() - daysBack * 24 * 60 * 60 * 1000);
    const url = `https://data.alpaca.markets/v2/stocks/${encodeURIComponent(ticker)}/bars?timeframe=1Min&start=${startDate.toISOString().slice(0, 10)}T00:00:00Z&end=${endDate.toISOString().slice(0, 10)}T23:59:59Z&adjustment=split&feed=iex&limit=1000`;
    const resp = await fetch(url, { headers: { "APCA-API-KEY-ID": apiKey.trim(), "APCA-API-SECRET-KEY": apiSecret.trim() } });
    if (!resp.ok) throw new Error(`Alpaca 1분봉 조회 실패 HTTP ${resp.status}`);
    return (await resp.json()).bars || [];
  };
  let rawBars = await fetchRange(calendarDays);
  if (rawBars.length < 60 && calendarDays < 14) rawBars = await fetchRange(14);
  const compactBars = rawBars.map((b) => [Number(b.o), Number(b.h), Number(b.l), Number(b.c)]);
  return {
    ticker, timeframe: "1Min", count: compactBars.length,
    latestClose: compactBars.length ? Number(compactBars[compactBars.length - 1][3].toFixed(4)) : null,
    bars: compactBars,
  };
}

async function syncTimemachineStatsFromHistory(tradeDate, env) {
  try {
    const { results: rows } = await env.DB.prepare(`
      SELECT ticker, rule_name, COUNT(*) AS total_runs,
        SUM(CASE WHEN rule_outcome = 'WIN' THEN 1 ELSE 0 END) AS wins,
        SUM(CASE WHEN rule_outcome = 'LOSS' THEN 1 ELSE 0 END) AS losses
      FROM trade_signals WHERE eod_close_price IS NOT NULL AND rule_outcome IN ('WIN', 'LOSS', 'EOD')
      GROUP BY ticker, rule_name
    `).all();
    for (const r of (rows || [])) {
      const n = Number(r.total_runs || 0);
      if (n <= 0) continue;
      const weight = Math.min(n / 20, 1);
      const estTarget = Number(((52.0 * (1 - weight)) + ((Number(r.wins || 0) / n) * 100 * weight)).toFixed(1));
      const estStop = Number(((33.0 * (1 - weight)) + ((Number(r.losses || 0) / n) * 100 * weight)).toFixed(1));
      const estEod = Number(Math.max(0, 100 - estTarget - estStop).toFixed(1));
      await env.DB.prepare(`
        INSERT INTO timemachine_stats (trade_date, ticker, rule_name, target_first_rate, stop_first_rate, eod_open_rate, sample_runs)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(trade_date, ticker, rule_name) DO UPDATE SET
          target_first_rate = excluded.target_first_rate, stop_first_rate = excluded.stop_first_rate,
          eod_open_rate = excluded.eod_open_rate, sample_runs = excluded.sample_runs
      `).bind(tradeDate, r.ticker, r.rule_name, estTarget, estStop, estEod, n).run();
    }
  } catch (_) {}
}

async function fetchPreMarketSnapshot(tradeDate, env, isRegularOpen) {
  const url = `https://data.alpaca.markets/v2/stocks/snapshots?symbols=${encodeURIComponent("QQQ,SPY,SOXX,VIXY")}&feed=iex`;
  const resp = await fetch(url, {
    headers: { "APCA-API-KEY-ID": env.ALPACA_API_KEY, "APCA-API-SECRET-KEY": env.ALPACA_SECRET_KEY },
  });
  if (!resp.ok) throw new Error(`Alpaca snapshots HTTP ${resp.status}`);
  const data = await resp.json();
  const snapshots = data?.snapshots || data || {};

  const pickChange = (snap) => {
    if (!snap || typeof snap !== "object") return { price: null, pct: null };
    const rawPrice = snap.latestTrade?.p ?? snap.minuteBar?.c ?? snap.dailyBar?.c ?? snap.prevDailyBar?.c ?? null;
    const rawPrev = snap.prevDailyBar?.c ?? null;
    const price = typeof rawPrice === "number" && !Number.isNaN(rawPrice) ? rawPrice : null;
    const prevClose = typeof rawPrev === "number" && !Number.isNaN(rawPrev) && rawPrev > 0 ? rawPrev : null;
    if (price === null || !prevClose) return { price: price !== null ? Number(price.toFixed(2)) : null, pct: null };
    return { price: Number(price.toFixed(2)), pct: Number((((price - prevClose) / prevClose) * 100).toFixed(2)) };
  };

  const qqq = pickChange(snapshots.QQQ);
  const spy = pickChange(snapshots.SPY);
  const soxx = pickChange(snapshots.SOXX);
  const vixy = pickChange(snapshots.VIXY);

  const futuresPct = await fetchKISNQESFuturesPct(env).catch(() => ({ nqPct: null, esPct: null }));
  const nq = { price: null, pct: futuresPct.nqPct ?? qqq.pct };
  const es = { price: null, pct: futuresPct.esPct ?? spy.pct };

  const qqqUp = (qqq.pct ?? 0) >= 0;
  const spyUp = (spy.pct ?? 0) >= 0;
  const vixSpike = (vixy.pct ?? 0) >= 5.0;

  let regime_code = "YELLOW";
  let regime_label_kr = isRegularOpen ? "정규장 시황 집계 중 (스냅샷 기준)" : "프리마켓/전일 마감 기준 · 혼조·관망 구간";

  if (qqq.pct !== null && spy.pct !== null) {
    if (qqqUp && spyUp && !vixSpike) {
      regime_code = "GREEN";
      regime_label_kr = "장전 우호 · QQQ/SPY 강세, 변동성 안정 (프리마켓 스켈핑 준비)";
    } else if (!qqqUp && !spyUp) {
      regime_code = "RED";
      regime_label_kr = "장전 경고 · QQQ/SPY 약세 (보수적 접근·관망 권장)";
    } else {
      regime_code = "YELLOW";
      regime_label_kr = "장전 혼조 · 지수 엇갈림 또는 변동성 확대";
    }
  }

  return { mode: isRegularOpen ? "LIVE_SNAPSHOT" : "PREMARKET", trade_date: tradeDate, regime_code, regime_label_kr, nq, es, qqq, spy, soxx, vixy };
}

async function evaluateEndOfDayOutcomes(tradeDate, env) {
  const { results: openSignals } = await env.DB.prepare(
    "SELECT * FROM trade_signals WHERE trade_date = ? AND (rule_outcome = 'OPEN' OR rule_outcome IS NULL OR eod_close_price IS NULL OR ret_15m IS NULL)"
  ).bind(tradeDate).all();

  let updatedCount = 0;
  for (const s of openSignals) {
    if (!s.signal_price) continue;
    const bars = await fetchAlpacaFullDayBars(s.ticker, tradeDate, env);
    if (!bars.length) continue;

    const signalTs = new Date(s.signal_time).getTime();
    const postBars = bars.filter((b) => new Date(b.t).getTime() >= signalTs);
    const targetBars = postBars.length ? postBars : bars;

    let outcome = "EOD", exitPrice = targetBars[targetBars.length - 1].c;
    const eodClosePrice = Number(bars[bars.length - 1].c.toFixed(4));
    let peakPct = -999, peakMins = 0;

    for (const b of targetBars) {
      const elapsedMins = (new Date(b.t).getTime() - signalTs) / 60000;
      const hiPct = Number((((b.h - s.signal_price) / s.signal_price) * 100).toFixed(2));
      if (hiPct > peakPct) { peakPct = hiPct; peakMins = Math.max(0, Math.round(elapsedMins)); }
      if (outcome === "EOD") {
        if (s.stop_price > 0 && b.l <= s.stop_price) { outcome = "LOSS"; exitPrice = s.stop_price; }
        else if (s.target_price > 0 && b.h >= s.target_price) { outcome = "WIN"; exitPrice = s.target_price; }
        else if (s.rule_name === "PRE_SR_FLIP" && elapsedMins >= 20 && b.c < s.signal_price) { outcome = "LOSS"; exitPrice = b.c; }
      }
    }

    const lastBarTs = new Date(targetBars[targetBars.length - 1].t).getTime();
    const getRetAt = (offsetMins) => {
      const targetTs = signalTs + offsetMins * 60 * 1000;
      if (lastBarTs < targetTs) return null;
      let picked = null;
      for (const b of targetBars) { if (new Date(b.t).getTime() <= targetTs) picked = b; else break; }
      return picked ? Number((((picked.c - s.signal_price) / s.signal_price) * 100).toFixed(2)) : null;
    };

    const ruleReturnPct = Number((((exitPrice - s.signal_price) / s.signal_price) * 100).toFixed(3));
    await env.DB.prepare(`
      UPDATE trade_signals
      SET rule_outcome = ?, eod_close_price = ?, rule_return_pct = ?,
          ret_15m = ?, ret_30m = ?, ret_60m = ?, ret_120m = ?, peak_pct = ?, peak_mins = ?
      WHERE id = ?
    `).bind(
      outcome, eodClosePrice, ruleReturnPct, getRetAt(15), getRetAt(30), getRetAt(60), getRetAt(120),
      peakPct === -999 ? null : peakPct, peakPct === -999 ? null : peakMins, s.id
    ).run();

    await insertAnalyticsLog(env, {
      trade_date: tradeDate, kst_slot: getKSTHourString(), ticker: s.ticker,
      entry_price: Number(s.signal_price), sr_level: Number(s.signal_price), rsi14: null, vol_ratio: null,
      res_count: 3, sup_count: 3, tp_pct: 10, sl_pct: 10, time_stop_mins: 20, outcome, ret_pct: ruleReturnPct, memo: "마감 자동 정산",
    });
    updatedCount++;
  }
  return updatedCount;
}

function getETOffsetHours(tradeDate) {
  const probe = new Date(`${tradeDate}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hour12: false }).formatToParts(probe);
  return (Number(parts.find((p) => p.type === "hour")?.value ?? 7) % 24) - 12;
}

function getRegularMarketWindowUTC(tradeDate) {
  const offsetHours = getETOffsetHours(tradeDate);
  return {
    startISO: `${tradeDate}T${String(9 - offsetHours).padStart(2, "0")}:30:00Z`,
    endISO: `${tradeDate}T${String(16 - offsetHours).padStart(2, "0")}:00:00Z`,
    isDst: offsetHours === -4,
  };
}

function getPremarketWindowUTC(tradeDate) {
  const offsetHours = getETOffsetHours(tradeDate);
  return {
    startISO: `${tradeDate}T${String(6 - offsetHours).padStart(2, "0")}:00:00Z`,
    endISO: `${tradeDate}T${String(9 - offsetHours).padStart(2, "0")}:25:00Z`,
    isDst: offsetHours === -4,
  };
}

async function fetchAlpacaPremarketBars(ticker, tradeDate, env) {
  const { startISO, endISO } = getPremarketWindowUTC(tradeDate);
  const resp = await fetch(`https://data.alpaca.markets/v2/stocks/${encodeURIComponent(ticker)}/bars?timeframe=1Min&start=${startISO}&end=${endISO}&feed=iex&limit=1000`, {
    headers: { "APCA-API-KEY-ID": env.ALPACA_API_KEY, "APCA-API-SECRET-KEY": env.ALPACA_SECRET_KEY },
  });
  return resp.ok ? ((await resp.json()).bars || []) : [];
}

async function fetchAlpacaFullDayBars(ticker, tradeDate, env) {
  const pre = getPremarketWindowUTC(tradeDate);
  const reg = getRegularMarketWindowUTC(tradeDate);
  const resp = await fetch(`https://data.alpaca.markets/v2/stocks/${encodeURIComponent(ticker)}/bars?timeframe=1Min&start=${pre.startISO}&end=${reg.endISO}&feed=iex&limit=1000`, {
    headers: { "APCA-API-KEY-ID": env.ALPACA_API_KEY, "APCA-API-SECRET-KEY": env.ALPACA_SECRET_KEY },
  });
  return resp.ok ? ((await resp.json()).bars || []) : [];
}

async function fetchAlpacaBars(ticker, tradeDate, env) {
  const { startISO, endISO } = getRegularMarketWindowUTC(tradeDate);
  const resp = await fetch(`https://data.alpaca.markets/v2/stocks/${ticker}/bars?timeframe=1Min&start=${startISO}&end=${endISO}&feed=iex&limit=1000`, {
    headers: { "APCA-API-KEY-ID": env.ALPACA_API_KEY, "APCA-API-SECRET-KEY": env.ALPACA_SECRET_KEY },
  });
  return resp.ok ? ((await resp.json()).bars || []) : [];
}

async function fetchIntradayVWAP(ticker, tradeDate, env) {
  const bars = await fetchAlpacaBars(ticker, tradeDate, env);
  if (!bars.length) return { price: 0, vwap: 0, changePct: 0, aboveVwap: true };
  let pvSum = 0, volSum = 0;
  for (const b of bars) { pvSum += (b.vw || b.c) * b.v; volSum += b.v; }
  const latest = bars[bars.length - 1], openPrice = bars[0].o;
  const vwap = volSum > 0 ? pvSum / volSum : latest.c;
  const changePct = openPrice > 0 ? ((latest.c - openPrice) / openPrice) * 100 : 0;
  return { price: Number(latest.c.toFixed(2)), vwap: Number(vwap.toFixed(2)), changePct: Number(changePct.toFixed(2)), aboveVwap: latest.c >= vwap };
}

function evaluateMarketRegime(qqq, spy, soxx, vixy) {
  if (!qqq.aboveVwap && !spy.aboveVwap) return { code: "RED", emoji: "🔴", labelKr: "역추세 경고 · 지수 약세(VWAP 하단), 보수적 접근" };
  if (qqq.aboveVwap && spy.aboveVwap && vixy.changePct < 5.0) return { code: "GREEN", emoji: "🟢", labelKr: "우호 장세 · 지수 강세(VWAP 상단), 스켈핑·돌파 유리" };
  return { code: "YELLOW", emoji: "🟡", labelKr: "혼조·주의 · 지수 엇갈림 또는 변동성 확대, 보수적 대응" };
}

async function sendTelegramPremarketAlert(env, ticker, pat, stopPrice, targetPrice) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const text = [
    `⚡ [프리마켓 스켈핑 신호 포착]`, ``,
    `📌 종목: ${ticker} (3저항→3지지 반등)`,
    `• 지지·저항 기준선: $${pat.srLevel} (±1.0%)`,
    `• 추천 진입가: $${pat.entryPrice}`,
    `• 기본 손절(-10%): $${stopPrice} | 목표(+10%): $${targetPrice}`,
    `• 시간 손절: 20분 내 본전 미회복 시 정리`,
    `• 보조지표: RSI(14) ${pat.rsi14 ?? "-"} | 거래량 ${pat.volRatio ?? "-"}배`,
  ].join("\n");
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
  });
}

function getETDateString() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

function getETMinutes() {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date());
  return (Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24) * 60 + Number(parts.find((p) => p.type === "minute")?.value ?? 0);
}

function getKSTHourString() {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", hour: "2-digit", hour12: false }).formatToParts(new Date());
  return `${String(Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24).padStart(2, "0")}:00`;
}

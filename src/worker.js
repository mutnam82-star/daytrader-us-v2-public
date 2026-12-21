let _kisTokenCache = { key: null, token: null, expiresAt: 0 };

const MIN_SCAN_PRICE = 0.10;
const MAX_SCAN_PRICE = 15.0;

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
        isPremarketOpen = etMins >= 240 && etMins < 565;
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
          const kisRes = await fetchKISOverseasMinuteBarsAutoExcd(ticker, exchange, env);
          if (kisRes.bars.length > 0) {
            return Response.json(
              { ticker, exchange: kisRes.exchange, source: "KIS_OPEN_API", count: kisRes.bars.length, bars: kisRes.bars },
              { headers: corsHeaders }
            );
          }
        }

        if (env.ALPACA_API_KEY && env.ALPACA_SECRET_KEY) {
          const today = getETDateString();
          let alpacaBars = await fetchAlpacaFullDayBars(ticker, today, env);
          let src = env.KIS_APP_KEY ? "ALPACA_FALLBACK" : "ALPACA_IEX";
          if (alpacaBars.length < 15) {
            const sipBars = await fetchAlpacaSipDelayedPremarketBars(ticker, today, env).catch(() => []);
            if (sipBars.length > alpacaBars.length) {
              alpacaBars = sipBars;
              src = "ALPACA_SIP_DELAYED";
            }
          }
          const normalized = (alpacaBars || []).slice(-120).map((b) => ({
            time: b.t, o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c), v: Number(b.v || 0),
          }));
          return Response.json(
            {
              ticker,
              exchange,
              source: src,
              note: src === "ALPACA_SIP_DELAYED"
                ? "Alpaca SIP 지연(15분+) 분봉으로 표시합니다."
                : (env.KIS_APP_KEY
                  ? "KIS 분봉 응답이 비어 있어 Alpaca 분봉으로 표시합니다."
                  : "KIS 키 미설정으로 Alpaca 분봉을 표시합니다."),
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

    // [GET] 내 감시 종목 실시간 프리마켓 3저항→3지지 현황 조회 (KIS 1분봉 우선 + Alpaca 폴백)
    if (url.pathname === "/api/watchlist-live" && request.method === "GET") {
      if ((!env.ALPACA_API_KEY || !env.ALPACA_SECRET_KEY) && (!env.KIS_APP_KEY || !env.KIS_APP_SECRET)) {
        return Response.json(
          { error: "우측 상단 [사용자 매뉴얼 & API 설정]에서 Alpaca 또는 KIS API 키를 입력해 주세요." },
          { status: 400, headers: corsHeaders }
        );
      }

      try {
        const today = getETDateString();
        const { results: rows } = await env.DB.prepare("SELECT ticker FROM watchlist ORDER BY added_at ASC").all();
        if (!rows.length) return Response.json({ results: [] }, { headers: corsHeaders });

        if (env.KIS_APP_KEY && env.KIS_APP_SECRET) {
          await getKISAccessToken(env).catch(() => null);
        }

        const context = await env.DB.prepare(
          "SELECT regime_code, qqq_above_vwap, soxx_above_vwap FROM market_context WHERE trade_date = ?"
        ).bind(today).first();
        const regimeCode = context?.regime_code || "CLOSED";

        const results = await runInBatches(rows, 4, 220, async ({ ticker }) => {
          const [barBundle, stats, existingSig] = await Promise.all([
            fetchBestPremarketBars(ticker, today, null, env),
            env.DB.prepare(
              "SELECT target_first_rate, stop_first_rate, sample_runs FROM timemachine_stats WHERE trade_date = ? AND ticker = ? ORDER BY rowid DESC LIMIT 1"
            ).bind(today, ticker).first(),
            env.DB.prepare(
              "SELECT id, ticker, signal_price, user_action, actual_entry_price, stop_price, target_price, slippage_pct, user_note FROM trade_signals WHERE trade_date = ? AND ticker = ? ORDER BY id DESC LIMIT 1"
            ).bind(today, ticker).first(),
          ]);

          const preBars = barBundle.bars;
          const srcLabel = barBundle.sourceLabel;

          if (!preBars.length) {
            const kisQuote = await fetchKISOverseasPrice(ticker, env, barBundle.exchange).catch(() => null);
            const livePrice = kisQuote?.price ?? null;
            return {
              ticker,
              triggered: false,
              status: kisQuote
                ? `KIS 현재가 반영 (${kisQuote.chgPct >= 0 ? "+" : ""}${kisQuote.chgPct.toFixed(1)}% · 분봉 대기)`
                : "프리마켓(18:00/20:00 KST) 데이터 대기 중",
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
              ? `3저항→3지지 반등 포착 ($${pat.srLevel} · ${srcLabel})`
              : (pat.srLevel
                ? `지지선($${pat.srLevel}) 양봉 반등 대기 · ${srcLabel}`
                : `프리마켓 탐색 중 (봉 ${preBars.length}/20+개 · ${srcLabel})`),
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
        });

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

    // [POST] 토스증권 스타일 실시간 프리마켓 급등주 + 3저항→3지지 자동 스캔
    if (url.pathname === "/api/auto-scan" && request.method === "POST") {
      const hasAlpaca = Boolean(env.ALPACA_API_KEY && env.ALPACA_SECRET_KEY);
      const hasKis = Boolean(env.KIS_APP_KEY && env.KIS_APP_SECRET);
      if (!hasAlpaca && !hasKis) {
        return Response.json(
          { error: "우측 상단 [사용자 매뉴얼 & API 설정]에서 Alpaca 또는 KIS API 키를 먼저 입력해 주세요." },
          { status: 400, headers: corsHeaders }
        );
      }

      const today = getETDateString();
      const warnings = [];
      let filteredNonCommonCount = 0;
      let kisRankingCount = 0;

      try {
        // KIS 키가 있으면 병렬/배치 호출 전 토큰 1회 선확보
        if (hasKis) {
          await getKISAccessToken(env).catch((e) => {
            warnings.push("KIS 토큰 발급 오류: " + e.message);
          });
        }

        const tickerMap = new Map();
        const addCandidate = (symbol, info) => {
          const clean = String(symbol || "").trim().toUpperCase();
          if (!isEligibleStockTicker(clean)) {
            if (clean) filteredNonCommonCount++;
            return;
          }
          const existing = tickerMap.get(clean);
          if (!existing) {
            tickerMap.set(clean, {
              ticker: clean,
              chgPct: Number.isFinite(info.chgPct) ? info.chgPct : null,
              snapPrice: info.snapPrice > 0 ? info.snapPrice : null,
              exchange: info.exchange || null,
              sourceTag: info.sourceTag || "",
              fromKisRanking: Boolean(info.fromKisRanking),
              isActive: Boolean(info.isActive),
              rankVol: Number(info.rankVol || 0),
            });
          } else {
            if (!existing.exchange && info.exchange) existing.exchange = info.exchange;
            if (info.fromKisRanking) existing.fromKisRanking = true;
            if (info.isActive) existing.isActive = true;
            if (info.snapPrice > 0 && (!existing.snapPrice || info.fromKisRanking)) existing.snapPrice = info.snapPrice;
            if (Number.isFinite(info.chgPct) && (existing.chgPct === null || info.fromKisRanking)) existing.chgPct = info.chgPct;
            if (Number(info.rankVol || 0) > existing.rankVol) existing.rankVol = Number(info.rankVol || 0);
          }
        };

        // 1) KIS 해외주식 실시간 상승률 순위 (토스증권 스타일 급등주 소스 · KIS 키 설정 시 우선 조회)
        if (hasKis) {
          const kisRankRes = await fetchKISOverseasGainers(env);
          warnings.push(...kisRankRes.warnings);
          const kisPicked = kisRankRes.items
            .filter((x) => x.price >= MIN_SCAN_PRICE && x.price <= MAX_SCAN_PRICE)
            .slice(0, 20);
          kisRankingCount = kisPicked.length;
          for (const item of kisPicked) {
            addCandidate(item.symbol, {
              chgPct: item.chgPct,
              snapPrice: item.price,
              exchange: item.exchange,
              sourceTag: "KIS 급등",
              fromKisRanking: true,
              rankVol: item.vol,
            });
          }
        }

        // 2) Alpaca 급등(movers) + 체결 상위(most-actives by trades/volume) 병합
        if (hasAlpaca) {
          const headers = { "APCA-API-KEY-ID": env.ALPACA_API_KEY, "APCA-API-SECRET-KEY": env.ALPACA_SECRET_KEY };
          const [activeTradeRes, activeVolRes, moverRes] = await Promise.all([
            fetch("https://data.alpaca.markets/v1beta1/screener/stocks/most-actives?by=trades&top=50", { headers }).catch(() => null),
            fetch("https://data.alpaca.markets/v1beta1/screener/stocks/most-actives?by=volume&top=50", { headers }).catch(() => null),
            fetch("https://data.alpaca.markets/v1beta1/screener/stocks/movers?top=50", { headers }).catch(() => null),
          ]);

          const activeTradeData = activeTradeRes?.ok ? await activeTradeRes.json() : { most_actives: [] };
          const activeVolData = activeVolRes?.ok ? await activeVolRes.json() : { most_actives: [] };
          const moverData = moverRes?.ok ? await moverRes.json() : { gainers: [] };

          // 급등주 (워런트 제외 후 최대 15종목만 뽑아 체결 상위 종목이 잘리지 않도록 함)
          let moverCount = 0;
          for (const item of (moverData.gainers || [])) {
            if (moverCount >= 15) break;
            const sym = String(item.symbol || "").trim().toUpperCase();
            if (!isEligibleStockTicker(sym)) { filteredNonCommonCount++; continue; }
            const p = Number(item.price || 0);
            const pct = Number(item.percent_change || 0);
            if (p >= MIN_SCAN_PRICE && p <= MAX_SCAN_PRICE) {
              addCandidate(sym, {
                chgPct: pct,
                snapPrice: p,
                sourceTag: "Alpaca 급등",
              });
              moverCount++;
            }
          }

          // 실시간 체결 상위 종목 (프리마켓 실거래 유동성 확보)
          for (const list of [activeTradeData.most_actives || [], activeVolData.most_actives || []]) {
            let actCount = 0;
            for (const item of list) {
              if (actCount >= 12) break;
              const sym = String(item.symbol || "").trim().toUpperCase();
              if (!isEligibleStockTicker(sym)) { filteredNonCommonCount++; continue; }
              addCandidate(sym, {
                sourceTag: "체결 상위",
                isActive: true,
                rankVol: Number(item.volume || item.trade_count || 0),
              });
              actCount++;
            }
          }
        }

        // 우선순위: KIS 급등 > 체결 상위(유동성) > Alpaca 급등 → 최대 24종목 분석
        const targets = Array.from(tickerMap.values())
          .sort((a, b) => {
            if (Number(b.fromKisRanking) !== Number(a.fromKisRanking)) return Number(b.fromKisRanking) - Number(a.fromKisRanking);
            if (Number(b.isActive) !== Number(a.isActive)) return Number(b.isActive) - Number(a.isActive);
            return (b.chgPct ?? -999) - (a.chgPct ?? -999);
          })
          .slice(0, 24);

        // Alpaca 배치 스냅샷 1회 호출로 전일 종가/실시간 등락률 확보
        const snapMap = hasAlpaca && targets.length
          ? await fetchAlpacaBatchSnapshots(targets.map((t) => t.ticker), env).catch(() => ({}))
          : {};

        // KIS 초당 호출 제한(EGW00201) 방지를 위해 4종목씩 배치 조회
        const rawResults = await runInBatches(targets, 4, 250, async (meta) => {
          const ticker = meta.ticker;
          const snap = snapMap[ticker] || null;

          // 배치 스냅샷에서 $15 초과 대형주 선제 제외 (불필요한 분봉 API 호출 절약)
          const prelimPrice = meta.snapPrice || snap?.price || 0;
          if (prelimPrice > MAX_SCAN_PRICE) return null;

          const barBundle = await fetchBestPremarketBars(ticker, today, meta.exchange, env);
          const preBars = barBundle.bars;
          const srcLabel = barBundle.sourceLabel;

          // 분봉이 아예 없을 때만 KIS 실시간 현재가 보정 호출
          if (!preBars.length) {
            const kisQuote = hasKis
              ? await fetchKISOverseasPrice(ticker, env, meta.exchange || barBundle.exchange).catch(() => null)
              : null;
            const livePrice = kisQuote?.price || meta.snapPrice || snap?.price || null;
            const livePct = kisQuote?.chgPct ?? (snap?.pct ?? meta.chgPct);
            if (livePrice && livePrice >= MIN_SCAN_PRICE && livePrice <= MAX_SCAN_PRICE) {
              const p = Number(livePrice.toFixed(4));
              const pctNum = livePct !== null && Number.isFinite(Number(livePct)) ? Number(livePct) : null;
              const isLiveSource = Boolean(kisQuote || meta.fromKisRanking);
              const tag = pctNum !== null
                ? `${pctNum >= 0 ? "급등 +" : "등락 "}${pctNum.toFixed(1)}%${isLiveSource ? "" : " (전일)"}`
                : (meta.isActive ? "체결 상위" : "후보");
              return {
                ticker,
                tag,
                triggered: false,
                status: kisQuote
                  ? "KIS 현재가 반영 (프리마켓 분봉 대기)"
                  : (meta.fromKisRanking ? "KIS 급등주 (분봉 대기)" : "급등 후보 (전일 종가 참고)"),
                price: p, srLevel: null, entryPrice: null,
                stopPrice: Number((p * 0.90).toFixed(4)), targetPrice: Number((p * 1.10).toFixed(4)),
                timeStopMins: 20, resCount: 0, supCount: 0, barCount: 0,
                rsi14: null, volRatio: null, indicatorOk: false,
                preVol: 0, preDollarVol: 0,
                chgPct: pctNum ?? 0,
                isLive: isLiveSource,
                source: kisQuote ? "KIS_QUOTE" : "PREV_CLOSE",
              };
            }
            return null;
          }

          const latest = preBars[preBars.length - 1];
          const latestPrice = Number(latest.c.toFixed(4));
          if (latestPrice < MIN_SCAN_PRICE || latestPrice > MAX_SCAN_PRICE) return null;

          // 전일 종가 기반 실시간 등락률 계산 (스냅샷 전일 종가 → KIS 순위 등락률 순)
          let livePct = null;
          if (snap?.prevClose && snap.prevClose > 0) {
            livePct = Number((((latestPrice - snap.prevClose) / snap.prevClose) * 100).toFixed(1));
          } else if (meta.fromKisRanking && Number.isFinite(meta.chgPct)) {
            livePct = Number(meta.chgPct.toFixed(1));
          } else if (snap?.pct !== null && snap?.pct !== undefined) {
            livePct = Number(snap.pct.toFixed(1));
          } else if (Number.isFinite(meta.chgPct)) {
            livePct = Number(meta.chgPct.toFixed(1));
          }

          const preVol = preBars.reduce((acc, b) => acc + Number(b.v || 0), 0);
          const preDollarVol = preBars.reduce((acc, b) => acc + Number(b.c || 0) * Number(b.v || 0), 0);
          const pat = detectPremarketSRFlip(preBars, 0.01, 3, 3, 5);
          const baseEntry = pat.triggered ? pat.entryPrice : latestPrice;

          const tag = livePct !== null
            ? (livePct >= 0 ? `급등 +${livePct.toFixed(1)}%` : `등락 ${livePct.toFixed(1)}%`)
            : (meta.isActive ? "체결 상위" : "실시간");

          return {
            ticker,
            tag,
            triggered: pat.triggered,
            status: pat.triggered
              ? `3저항→3지지 반등 포착 (${srcLabel})`
              : (pat.srLevel
                ? `지지선($${pat.srLevel}) 반등 대기 · ${srcLabel}`
                : (preBars.length < 20
                  ? `급등 후보 (봉 ${preBars.length}/20개 · ${srcLabel})`
                  : `급등주 탐색 중 (봉 ${preBars.length}개 · ${srcLabel})`)),
            price: latestPrice,
            srLevel: pat.srLevel,
            entryPrice: pat.entryPrice,
            stopPrice: Number((baseEntry * 0.90).toFixed(4)),
            targetPrice: Number((baseEntry * 1.10).toFixed(4)),
            timeStopMins: 20,
            resCount: pat.resCount,
            supCount: pat.supCount,
            barCount: preBars.length,
            rsi14: pat.rsi14,
            volRatio: pat.volRatio,
            indicatorOk: pat.indicatorOk,
            preVol: Math.round(preVol),
            preDollarVol: Math.round(preDollarVol),
            chgPct: livePct ?? 0,
            isLive: true,
            source: barBundle.source,
          };
        });

        // 정렬: ① 패턴 포착 → ② 실시간 분봉(20봉+) 보유 → ③ 보조지표 통과 → ④ 상승률 높은 급등주 → ⑤ 프리마켓 거래대금 → (전일 종가 전용 종목은 최하위)
        const results = rawResults
          .filter(Boolean)
          .sort((a, b) => {
            if (Number(b.triggered) !== Number(a.triggered)) return Number(b.triggered) - Number(a.triggered);
            const aReady = a.barCount >= 20 ? 1 : 0;
            const bReady = b.barCount >= 20 ? 1 : 0;
            if (bReady !== aReady) return bReady - aReady;
            if (Number(b.isLive) !== Number(a.isLive)) return Number(b.isLive) - Number(a.isLive);
            if (Number(b.indicatorOk) !== Number(a.indicatorOk)) return Number(b.indicatorOk) - Number(a.indicatorOk);
            if ((b.chgPct || 0) !== (a.chgPct || 0)) return (b.chgPct || 0) - (a.chgPct || 0);
            return b.preDollarVol - a.preDollarVol;
          })
          .slice(0, 15);

        return Response.json(
          {
            tradeDate: today,
            results,
            meta: {
              kisRankingCount,
              filteredNonCommonCount,
              candidateCount: targets.length,
              liveBarCount: results.filter((r) => r.barCount > 0).length,
              patternCount: results.filter((r) => r.triggered).length,
              warnings,
            },
          },
          { headers: corsHeaders }
        );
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

    // 프리마켓 04:00 ~ 09:25 ET (겨울철 18:00 ~ 23:25 KST)
    if (mins >= 240 && mins <= 565) {
      if (env.KIS_APP_KEY && env.KIS_APP_SECRET) {
        await getKISAccessToken(env).catch(() => null);
      }
      const { results: rows } = await env.DB.prepare("SELECT ticker FROM watchlist").all();
      const watchlist = (rows || []).map((r) => r.ticker);

      for (const ticker of watchlist) {
        const barBundle = await fetchBestPremarketBars(ticker, today, null, env);
        const preBars = barBundle.bars;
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
          outcome: "SIGNAL", ret_pct: null, memo: `프리마켓 자동 포착 (${barBundle.sourceLabel})`,
        });

        await sendTelegramPremarketAlert(env, ticker, pat, stopPrice, targetPrice, barBundle.sourceLabel);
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

function isEligibleStockTicker(symbol) {
  if (!/^[A-Z]{1,5}$/.test(symbol)) return false;
  // 5글자 티커 끝자리 W(워런트), U(유닛), R(신주인수권/권리), Q(회생/상폐) 제외
  if (symbol.length === 5 && /[WURQ]$/.test(symbol)) return false;
  return true;
}

async function runInBatches(items, batchSize, delayMs, workerFn) {
  const out = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const chunk = await Promise.all(slice.map((item, idx) => workerFn(item, i + idx)));
    out.push(...chunk);
    if (delayMs > 0 && i + batchSize < items.length) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return out;
}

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
  if (!appKey || !appSecret) throw new Error("KIS App Key/Secret 미설정");

  const cacheKey = `kis_token_${appKey.slice(0, 12)}_${appKey.slice(-6)}`;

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

// KIS 해외주식 상승률 순위 조회 (NAS / NYS) — 토스증권 스타일 급등주 후보 확보
async function fetchKISOverseasGainers(env) {
  const warnings = [];
  if (!env.KIS_APP_KEY || !env.KIS_APP_SECRET) return { items: [], warnings };

  let token = null;
  try {
    token = await getKISAccessToken(env);
  } catch (e) {
    warnings.push("KIS 급등주 조회 건너뜀(토큰): " + e.message);
    return { items: [], warnings };
  }

  const baseUrl = (env.KIS_BASE_URL || "https://openapi.koreainvestment.com:9443").replace(/\/+$/, "");
  const items = [];

  for (const excd of ["NAS", "NYS"]) {
    try {
      const qs = new URLSearchParams({
        AUTH: "",
        EXCD: excd,
        GUBN: "1",     // 1: 상승률 순위
        NDAY: "0",     // 0: 당일
        VOL_RANG: "1", // 1: 거래량 1백주 이상 (극소량 허수 급등 방지)
        KEYB: "",
      });
      const resp = await fetch(`${baseUrl}/uapi/overseas-stock/v1/ranking/updown-rate?${qs.toString()}`, {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          authorization: `Bearer ${token}`,
          appkey: env.KIS_APP_KEY.trim(),
          appsecret: env.KIS_APP_SECRET.trim(),
          tr_id: "HHDFS76290000",
          custtype: "P",
        },
      });
      if (!resp.ok) {
        warnings.push(`KIS 상승률(${excd}) HTTP ${resp.status}`);
        continue;
      }
      const data = await resp.json();
      if (data.rt_cd && data.rt_cd !== "0") {
        warnings.push(`KIS 상승률(${excd}): ${data.msg1 || data.rt_cd}`);
        continue;
      }
      const rows = Array.isArray(data.output2) ? data.output2 : [];
      for (const r of rows) {
        const symbol = String(r.symb || "").trim().toUpperCase();
        const price = Number(r.last || 0);
        const chgPct = Number(r.rate || 0);
        const vol = Number(r.tvol || 0);
        if (symbol && price > 0 && Number.isFinite(chgPct)) {
          items.push({ symbol, price, chgPct, vol, exchange: excd });
        }
      }
    } catch (e) {
      warnings.push(`KIS 상승률(${excd}) 예외: ${e.message}`);
    }
  }

  items.sort((a, b) => b.chgPct - a.chgPct);
  return { items, warnings };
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
async function fetchKISOverseasPrice(ticker, env, hintExchange = null) {
  if (!env.KIS_APP_KEY || !env.KIS_APP_SECRET) return null;
  const token = await getKISAccessToken(env);
  const baseUrl = (env.KIS_BASE_URL || "https://openapi.koreainvestment.com:9443").replace(/\/+$/, "");

  const order = hintExchange
    ? [hintExchange, ...["NAS", "NYS", "AMS"].filter((e) => e !== hintExchange)]
    : ["NAS", "NYS", "AMS"];

  for (const excd of order) {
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
      o: Number(r.open ?? r.o ?? 0),
      h: Number(r.high ?? r.h ?? 0),
      l: Number(r.low ?? r.l ?? 0),
      c: Number(r.last ?? r.close ?? r.c ?? 0),
      v: Number(r.evol ?? r.tvol ?? r.v ?? 0),
    };
  }).filter((b) => b.c > 0 && b.h > 0 && b.l > 0).reverse();
}

async function fetchKISOverseasMinuteBarsAutoExcd(ticker, hintExchange, env) {
  const order = hintExchange
    ? [hintExchange, ...["NAS", "NYS", "AMS"].filter((e) => e !== hintExchange)]
    : ["NAS", "NYS", "AMS"];
  for (const excd of order) {
    try {
      const bars = await fetchKISOverseasMinuteBars(ticker, excd, env);
      if (bars.length > 0) return { bars, exchange: excd };
    } catch (_) {}
  }
  return { bars: [], exchange: hintExchange || "NAS" };
}

// 3단계 프리마켓 1분봉 확보: ① KIS 실시간(PINC=1) → ② Alpaca IEX → ③ Alpaca SIP(15분+ 지연)
async function fetchBestPremarketBars(ticker, tradeDate, hintExchange, env) {
  let bestBars = [];
  let bestSource = "NONE";
  let bestLabel = "-";
  let usedExchange = hintExchange || null;

  // ① KIS 실시간 1분봉 (소형주 프리마켓 체결 포함)
  if (env.KIS_APP_KEY && env.KIS_APP_SECRET) {
    const kisRes = await fetchKISOverseasMinuteBarsAutoExcd(ticker, hintExchange, env).catch(() => ({ bars: [], exchange: hintExchange }));
    if (kisRes.bars.length > 0) {
      bestBars = kisRes.bars;
      bestSource = "KIS_OPEN_API";
      bestLabel = "KIS";
      usedExchange = kisRes.exchange;
      if (bestBars.length >= 20) {
        return { bars: bestBars, source: bestSource, sourceLabel: bestLabel, exchange: usedExchange };
      }
    }
  }

  // ② Alpaca IEX 1분봉
  if (env.ALPACA_API_KEY && env.ALPACA_SECRET_KEY) {
    const iexBars = await fetchAlpacaPremarketBars(ticker, tradeDate, env).catch(() => []);
    if (iexBars.length > bestBars.length) {
      bestBars = iexBars;
      bestSource = "ALPACA_IEX";
      bestLabel = "IEX";
      if (bestBars.length >= 20) {
        return { bars: bestBars, source: bestSource, sourceLabel: bestLabel, exchange: usedExchange };
      }
    }

    // ③ Alpaca SIP 지연(16분 전까지) 1분봉 — 무료 계정에서도 지원될 경우 전체 시장 분봉 확보
    const sipBars = await fetchAlpacaSipDelayedPremarketBars(ticker, tradeDate, env).catch(() => []);
    if (sipBars.length > bestBars.length) {
      bestBars = sipBars;
      bestSource = "ALPACA_SIP_DELAYED";
      bestLabel = "SIP지연";
    }
  }

  return { bars: bestBars, source: bestSource, sourceLabel: bestLabel, exchange: usedExchange };
}

async function fetchAlpacaBatchSnapshots(tickers, env) {
  if (!tickers.length || !env.ALPACA_API_KEY || !env.ALPACA_SECRET_KEY) return {};
  const map = {};
  const headers = { "APCA-API-KEY-ID": env.ALPACA_API_KEY, "APCA-API-SECRET-KEY": env.ALPACA_SECRET_KEY };
  for (let i = 0; i < tickers.length; i += 30) {
    const chunk = tickers.slice(i, i + 30);
    const url = `https://data.alpaca.markets/v2/stocks/snapshots?symbols=${encodeURIComponent(chunk.join(","))}&feed=iex`;
    const resp = await fetch(url, { headers });
    if (!resp.ok) continue;
    const data = await resp.json();
    const snaps = data?.snapshots || data || {};
    for (const [sym, snap] of Object.entries(snaps)) {
      if (!snap || typeof snap !== "object") continue;
      const rawPrice = snap.latestTrade?.p ?? snap.minuteBar?.c ?? snap.dailyBar?.c ?? snap.prevDailyBar?.c ?? null;
      const rawPrev = snap.prevDailyBar?.c ?? null;
      const price = typeof rawPrice === "number" && rawPrice > 0 ? Number(rawPrice.toFixed(4)) : null;
      const prevClose = typeof rawPrev === "number" && rawPrev > 0 ? Number(rawPrev.toFixed(4)) : null;
      const pct = price !== null && prevClose !== null ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : null;
      map[sym.toUpperCase()] = { price, prevClose, pct };
    }
  }
  return map;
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
  const workBars = Array.isArray(bars) && bars.length > 180 ? bars.slice(-180) : (bars || []);
  const n = workBars.length;
  const rsi14 = calcLatestRSI(workBars, 14);
  const volRatio = calcLatestVolRatio(workBars, 20);
  const indicatorOk = (rsi14 !== null && rsi14 >= 15 && rsi14 <= 55) && (volRatio !== null && volRatio >= 0.7);

  if (n < Math.max(20, minRes + minSup)) {
    return { triggered: false, srLevel: null, entryPrice: null, resCount: 0, supCount: 0, rsi14, volRatio, indicatorOk };
  }

  const opens = workBars.map((b) => Number(b.o));
  const highs = workBars.map((b) => Number(b.h));
  const lows = workBars.map((b) => Number(b.l));
  const closes = workBars.map((b) => Number(b.c));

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
        const entrySlice = workBars.slice(0, entryPos + 1);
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

// 프리마켓 04:00 ET(겨울철 18:00 KST)부터 09:25 ET(23:25 KST)까지 포함해 충분한 1분봉 확보
function getPremarketWindowUTC(tradeDate) {
  const offsetHours = getETOffsetHours(tradeDate);
  return {
    startISO: `${tradeDate}T${String(4 - offsetHours).padStart(2, "0")}:00:00Z`,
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

async function fetchAlpacaSipDelayedPremarketBars(ticker, tradeDate, env) {
  const { startISO, endISO } = getPremarketWindowUTC(tradeDate);
  const startMs = Date.parse(startISO);
  const endLimitMs = Math.min(Date.parse(endISO), Date.now() - 16 * 60 * 1000);
  if (!Number.isFinite(startMs) || !Number.isFinite(endLimitMs) || endLimitMs <= startMs) return [];
  const safeEndISO = new Date(endLimitMs).toISOString();
  const resp = await fetch(`https://data.alpaca.markets/v2/stocks/${encodeURIComponent(ticker)}/bars?timeframe=1Min&start=${startISO}&end=${safeEndISO}&feed=sip&limit=1000`, {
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

async function sendTelegramPremarketAlert(env, ticker, pat, stopPrice, targetPrice, sourceLabel = "") {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const text = [
    `⚡ [프리마켓 스켈핑 신호 포착]`, ``,
    `📌 종목: ${ticker} (3저항→3지지 반등${sourceLabel ? ` · ${sourceLabel}` : ""})`,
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

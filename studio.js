import './pottery.js';
import {stories} from './stories.js';
import {GLAZES,suggest,validPattern,glazeCanvas,parseGlaze} from './glaze.js';
// QA-only frame capture. No timers, RAF, DOM, globals, or adaptive FPS target.
// Feed the renderer's raw RAF/performance timestamp, never its clamped physics dt.
const DEFAULTS = Object.freeze({
  enabled: false, targetHz: 60, warmupMs: 1500, minSamples: 600,
  minDurationMs: 10000, maxSamples: 36000, maxLateRatio: .01,
});

function stats(values) {
  if (!values.length) return { count: 0, mean: null, p50: null, p95: null, p99: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = p => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
  return {
    count: values.length, mean: values.reduce((a, b) => a + b, 0) / values.length,
    p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: sorted.at(-1),
  };
}

const finiteNonnegative = n => Number.isFinite(n) && n >= 0;

function summarize(frames, budgetMs) {
  const intervalMs = stats(frames.map(f => f.intervalMs));
  const renderMs = stats(frames.filter(f => f.renderMs !== null).map(f => f.renderMs));
  const durationMs = frames.reduce((sum, frame) => sum + frame.intervalMs, 0);
  return {
    sampleCount: frames.length, durationMs,
    averageFps: durationMs ? frames.length * 1000 / durationMs : null,
    intervalMs, renderMs,
    lateFrames: frames.filter(f => f.intervalMs > budgetMs * 1.5).length,
    stallsOver50Ms: frames.filter(f => f.intervalMs > 50).length,
    workload: {
      drawCalls: stats(frames.filter(f => f.drawCalls !== null).map(f => f.drawCalls)),
      triangles: stats(frames.filter(f => f.triangles !== null).map(f => f.triangles)),
    },
  };
}

function gate(metrics, scene, config, tailGapMs) {
  const reasons = [];
  if (scene.overflow) reasons.push('capture-limit-reached');
  if (metrics.sampleCount < config.minSamples) reasons.push('too-few-samples');
  if (metrics.durationMs < config.minDurationMs) reasons.push('too-short');
  if (reasons.length) return { status: 'insufficient', reasons };
  const budgetMs = 1000 / config.targetHz;
  if (metrics.intervalMs.p95 > budgetMs * 1.5) reasons.push('p95-over-1.5-frame-budget');
  if (metrics.intervalMs.p99 > budgetMs * 2) reasons.push('p99-over-2-frame-budgets');
  if (metrics.lateFrames / metrics.sampleCount > config.maxLateRatio) reasons.push('too-many-late-frames');
  if (metrics.stallsOver50Ms) reasons.push('visible-stall-over-50ms');
  // A renderer can freeze after collecting enough good samples. No following
  // RAF then exists to report the long interval; the capture cutoff closes it.
  if (tailGapMs !== null && tailGapMs > 50) reasons.push('visible-tail-over-50ms');
  if (metrics.renderMs.p95 !== null && metrics.renderMs.p95 > budgetMs) reasons.push('render-p95-over-frame-budget');
  return { status: reasons.length ? 'fail' : 'pass', reasons };
}

/**
 * Capture at the end of an existing render callback:
 *   probe.feed({ now: rafTimestamp, renderMs, sceneId: 'studio', phase: 'sculpt',
 *                visible: document.visibilityState === 'visible', drawCalls, triangles });
 * If RAF stops while hidden, call setVisibility on that transition. Resume starts
 * a new baseline, but never restarts the scene's one-time visible warmup budget.
 * report() is a detached snapshot, including raw samples, suitable for a QA <pre>.
 */
function createMotionProbe(options = {}) {
  const config = { ...DEFAULTS, ...options };
  for (const key of ['targetHz', 'minSamples', 'minDurationMs', 'maxSamples']) {
    if (!Number.isFinite(config[key]) || config[key] <= 0) throw new RangeError(`Invalid ${key}`);
  }
  if (!finiteNonnegative(config.warmupMs) || !finiteNonnegative(config.maxLateRatio)) throw new RangeError('Invalid motion thresholds');
  if (config.targetHz < 60) throw new RangeError('Motion QA requires a target of at least 60 Hz');
  const scenes = new Map();

  function getScene(id) {
    if (!scenes.has(id)) scenes.set(id, {
      frames: [], lastNow: null, active: true, hiddenAt: null, overflow: 0,
      warmupRemainingMs: config.warmupMs,
      exclusions: {
        baselineFrames: 0, warmupFrames: 0, warmupIntervalMs: 0,
        hiddenFeeds: 0, backgroundFeeds: 0, hiddenTransitions: 0, hiddenMs: 0,
        invalidTimestamps: 0, nonIncreasingTimestamps: 0, missingRenderTimings: 0,
      },
    });
    return scenes.get(id);
  }

  function visibility(scene, active, now) {
    if (active === scene.active) return;
    scene.active = active;
    scene.lastNow = null;
    if (!active) {
      scene.exclusions.hiddenTransitions++;
      scene.hiddenAt = finiteNonnegative(now) ? now : null;
    } else {
      if (scene.hiddenAt !== null && finiteNonnegative(now) && now >= scene.hiddenAt) {
        scene.exclusions.hiddenMs += now - scene.hiddenAt;
      }
      scene.hiddenAt = null;
    }
  }

  function setVisibility(sceneId = 'default', visible, now, { background = false } = {}) {
    if (!config.enabled) return;
    visibility(getScene(String(sceneId)), Boolean(visible) && !background, now);
  }

  function feed({ now, renderMs, sceneId = 'default', phase = 'default', visible = true,
    background = false, drawCalls, triangles } = {}) {
    if (!config.enabled) return;
    const scene = getScene(String(sceneId));
    visibility(scene, Boolean(visible) && !background, now);
    if (!scene.active) {
      scene.exclusions.hiddenFeeds++;
      if (background) scene.exclusions.backgroundFeeds++;
      return;
    }
    if (!finiteNonnegative(now)) { scene.exclusions.invalidTimestamps++; return; }
    if (scene.lastNow === null) {
      scene.lastNow = now;
      scene.exclusions.baselineFrames++;
      return;
    }
    const intervalMs = now - scene.lastNow;
    if (intervalMs <= 0) { scene.exclusions.nonIncreasingTimestamps++; return; }
    scene.lastNow = now;
    if (scene.warmupRemainingMs > 0) {
      const previousRemaining = scene.warmupRemainingMs;
      scene.warmupRemainingMs = Math.max(0, previousRemaining - intervalMs);
      if (intervalMs <= previousRemaining) {
        scene.exclusions.warmupFrames++;
        scene.exclusions.warmupIntervalMs += intervalMs;
        return;
      }
      // Preserve a whole interval crossing the warmup boundary: a visible long
      // frame must never disappear because its first milliseconds were warmup.
    }
    if (scene.frames.length >= config.maxSamples) { scene.overflow++; return; }
    if (!finiteNonnegative(renderMs)) scene.exclusions.missingRenderTimings++;
    scene.frames.push({
      now, intervalMs, phase: String(phase),
      renderMs: finiteNonnegative(renderMs) ? renderMs : null,
      drawCalls: finiteNonnegative(drawCalls) ? drawCalls : null,
      triangles: finiteNonnegative(triangles) ? triangles : null,
    });
  }

  function report({ now } = {}) {
    const sceneReports = Object.create(null);
    const budgetMs = 1000 / config.targetHz;
    for (const [id, scene] of scenes) {
      const metrics = summarize(scene.frames, budgetMs);
      // This is a censored interval (no next frame), not a fabricated frame.
      // Hidden scenes have no pending visible interval and must be exempt.
      const tailGapMs = scene.active && scene.lastNow !== null && finiteNonnegative(now) && now >= scene.lastNow
        ? now - scene.lastNow : null;
      const phaseFrames = new Map();
      for (const frame of scene.frames) {
        if (!phaseFrames.has(frame.phase)) phaseFrames.set(frame.phase, []);
        phaseFrames.get(frame.phase).push(frame);
      }
      const phases = Object.create(null);
      for (const [phase, frames] of phaseFrames) phases[phase] = summarize(frames, budgetMs);
      sceneReports[id] = {
        ...metrics, gate: gate(metrics, scene, config, tailGapMs), phases,
        lastFrameAt: scene.lastNow, tailGapMs,
        maxObservedGapMs: Math.max(metrics.intervalMs.max ?? 0, tailGapMs ?? 0),
        visible: scene.active, warmupRemainingMs: scene.warmupRemainingMs,
        excluded: { ...scene.exclusions, captureLimitFrames: scene.overflow },
        rawFrames: scene.frames.map(frame => ({ ...frame })),
      };
    }
    return {
      enabled: Boolean(config.enabled), targetHz: config.targetHz, budgetMs,
      criteria: {
        minSamples: config.minSamples, minDurationMs: config.minDurationMs,
        warmupMs: config.warmupMs, maxSamples: config.maxSamples,
        p95IntervalMaxMs: budgetMs * 1.5, p99IntervalMaxMs: budgetMs * 2,
        maxLateRatio: config.maxLateRatio, maxStallsOver50Ms: 0,
        renderP95MaxMs: budgetMs,
      },
      notes: [
        'Intervals are raw consecutive visible frame timestamps, never clamped simulation deltas.',
        'Warmup is consumed once per scene by visible intervals; visibility changes do not restart it.',
        'An interval crossing the warmup boundary is retained in full, including visible stalls.',
        'Visibility gaps and the first resumed frame are excluded; callers must signal visibility changes.',
        'A cutoff timestamp checks the unfinished visible tail separately; it is not counted as a completed frame.',
        'A passing frame gate is necessary, not a replacement for visual interaction review.',
      ],
      scenes: sceneReports,
    };
  }

  return Object.freeze({ enabled: Boolean(config.enabled), feed, setVisibility, report, reset: () => scenes.clear() });
}



const CAPTURE_MS = 20000;
const COUNTDOWN_MS = 2000;
const noop = () => {};

/**
 * Opt-in local performance diagnostics. Production callers pass enabled:false and receive
 * inert callbacks: no DOM, browser listeners, timers, or additional RAF loops.
 * Render callbacks consume the existing renderer RAF, while the page sampler and
 * optional scroll driver have independent, button-started, bounded RAF loops.
 */
function installMotionQA({ enabled = false } = {}) {
  if (!enabled) return Object.freeze({
    callbacks: () => ({ onFrame: noop, onVisibility: noop }), report: () => null, dispose: noop,
  });

  const rendererProbe = createMotionProbe({ enabled: true });
  const pageProbe = createMotionProbe({ enabled: true });
  const sceneVisibility = new Map();
  const sceneCallbacks = new Map();
  let active = false, pending = false, disposed = false;
  let pageFrame = 0, scrollFrame = 0, countdownTimer = 0, stopTimer = 0;
  let scenario = null, startedAt = null, startNow = 0, lastReport = null;
  let maxScroll = 0;
  let diagnostics = null, longTaskObserver = null, previousPageFrame = null;
  const viewport = () => ({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio });
  const sameViewport = (left, right) => left.width === right.width && left.height === right.height && left.dpr === right.dpr;

  function onViewportResize() {
    if (!active || !diagnostics) return;
    const now = performance.now(), current = viewport();
    const previous = diagnostics.viewportResizeEvents.at(-1) || diagnostics.viewportStart;
    if (!sameViewport(previous, current)) diagnostics.viewportChanged = true;
    diagnostics.viewportResizeEvents.push({ now, sinceStartMs: now - startNow, ...current });
  }

  // Layout reads are restricted to visibility transitions and detected long
  // frames. The normal frame path only compares timestamps.
  function diagnosticContext(extraSceneId = null) {
    const readStarted = performance.now();
    const canvases = [];
    for (const [id, visible] of sceneVisibility) {
      if (!visible && id !== extraSceneId) continue;
      const canvas = document.getElementById(id);
      if (!canvas?.getBoundingClientRect) continue;
      const bounds = canvas.getBoundingClientRect();
      canvases.push({
        sceneId: id, reportedVisible: visible,
        intersectsViewport: bounds.bottom > 0 && bounds.right > 0 && bounds.top < window.innerHeight && bounds.left < window.innerWidth,
        bounds: { top: bounds.top, left: bounds.left, right: bounds.right, bottom: bounds.bottom, width: bounds.width, height: bounds.height },
      });
    }
    return {
      scrollY: window.scrollY, documentHidden: document.hidden,
      visibleSceneIds: [...sceneVisibility].filter(([, visible]) => visible).map(([id]) => id),
      canvases, contextReadMs: performance.now() - readStarted,
    };
  }

  function recordLongTasks(entries, cutoff = Infinity) {
    if (!diagnostics) return;
    for (const entry of entries) {
      if (entry.startTime < startNow || entry.startTime >= cutoff) continue;
      diagnostics.longTasks.push({
        startTime: entry.startTime, sinceStartMs: entry.startTime - startNow,
        duration: entry.duration, name: entry.name,
        attribution: Array.from(entry.attribution || [], item => ({
          name: item.name, containerType: item.containerType,
          containerName: item.containerName, containerId: item.containerId,
          containerSrc: item.containerSrc,
        })),
      });
    }
  }

  function beginDiagnostics() {
    previousPageFrame = null;
    diagnostics = {
      longTaskSupport: 'unsupported', longTaskError: null, longTasks: [],
      viewportStart: { now: startNow, ...viewport() }, viewportEnd: null, viewportResizeEvents: [], viewportChanged: false,
      initialSceneVisibility: Object.fromEntries(sceneVisibility),
      visibilityTransitions: [], pageLongFrames: [],
      notes: [
        'All diagnostic timestamps use the same performance clock as raw frames.',
        'Bounds and scrollY are read only on visibility transitions or page intervals over 50 ms.',
        'contextReadMs exposes diagnostic layout-read cost; a nearby event is correlation, not proof of cause.',
        'Long-task entries describe main-thread tasks; absence does not rule out GPU or compositor stalls.',
      ],
    };
    const Observer = globalThis.PerformanceObserver;
    if (typeof Observer !== 'function' || (Observer.supportedEntryTypes && !Observer.supportedEntryTypes.includes('longtask'))) return;
    try {
      longTaskObserver = new Observer(list => { if (active) recordLongTasks(list.getEntries()); });
      longTaskObserver.observe({ type: 'longtask', buffered: false });
      diagnostics.longTaskSupport = 'supported';
    } catch (error) {
      longTaskObserver?.disconnect();
      longTaskObserver = null;
      diagnostics.longTaskSupport = 'failed';
      diagnostics.longTaskError = String(error?.message || error);
    }
  }

  function endDiagnostics(cutoff) {
    if (!longTaskObserver) return;
    recordLongTasks(longTaskObserver.takeRecords(), cutoff);
    longTaskObserver.disconnect();
    longTaskObserver = null;
  }

  const panel = document.createElement('details');
  panel.id = 'motion-qa';
  panel.innerHTML = `
    <summary>流畅度验收</summary>
    <div class="mqa-body">
      <p>固定 60 帧目标；每次先等 2 秒，再采样 20 秒。连续帧与渲染耗时分别记录。</p>
      <div class="mqa-actions">
        <button type="button" data-scenario="manual">采样 20 秒</button>
        <button type="button" data-scenario="scroll">开始滚动采样</button>
        <button type="button" data-scenario="hold">持续按压测试</button>
        <button type="button" data-action="report">报告</button>
        <button type="button" data-action="cancel" disabled>停止采样</button>
      </div>
      <p id="motion-qa-status" role="status" aria-live="polite">尚未采样。按压测试需要亲自拖动或持续按住陶坯。</p>
      <pre id="motion-qa-summary">尚无报告</pre>
      <details class="mqa-raw"><summary>完整原始报告</summary><pre id="motion-qa-report">null</pre></details>
    </div>`;
  const style = document.createElement('style');
  style.textContent = `
    #motion-qa { position:fixed; right:12px; bottom:12px; z-index:2147483600; width:min(360px,calc(100vw - 24px)); color:#f3f0df; background:#191e1cf5; border:1px solid #70786a; border-radius:12px; box-shadow:0 6px 24px #0005; font:12px/1.5 system-ui,sans-serif; text-align:left; }
    #motion-qa > summary { cursor:pointer; padding:10px 14px; font-weight:650; user-select:none; }
    #motion-qa .mqa-body { padding:0 14px 12px; max-height:65vh; overflow:auto; }
    #motion-qa p { margin:8px 0; color:#cfdbc8; font:inherit; }
    #motion-qa .mqa-actions { display:flex; gap:6px; flex-wrap:wrap; }
    #motion-qa button { cursor:pointer; border:1px solid #738472; background:#303d32; color:#f4f6ed; border-radius:7px; padding:6px 9px; font:inherit; }
    #motion-qa button:disabled { opacity:.4; cursor:default; }
    #motion-qa button:focus-visible, #motion-qa summary:focus-visible { outline:2px solid #d3e4a1; outline-offset:2px; }
    #motion-qa pre { white-space:pre-wrap; overflow-wrap:anywhere; color:#e5eddb; background:#101612; border-radius:6px; padding:9px; font:11px/1.55 ui-monospace,monospace; margin:9px 0; text-align:left; }
    #motion-qa .mqa-raw summary { cursor:pointer; }
    #motion-qa-report { max-height:240px; overflow:auto; }
  `;
  document.head.append(style);
  document.body.append(panel);
  const heading = panel.querySelector(':scope > summary');
  const status = panel.querySelector('#motion-qa-status');
  const summary = panel.querySelector('#motion-qa-summary');
  const rawReport = panel.querySelector('#motion-qa-report');
  const starts = [...panel.querySelectorAll('[data-scenario]')];
  const reportButton = panel.querySelector('[data-action="report"]');
  const cancelButton = panel.querySelector('[data-action="cancel"]');

  function setBusy(busy) {
    starts.forEach(button => { button.disabled = busy; });
    reportButton.disabled = busy;
    cancelButton.disabled = !busy;
  }

  function callbacks(sceneId) {
    const id = String(sceneId);
    if (sceneCallbacks.has(id)) return sceneCallbacks.get(id);
    sceneVisibility.set(id, true);
    const handlers = Object.freeze({
      onFrame(frame = {}) {
        if (!active || disposed) return;
        const visible = frame.visible ?? sceneVisibility.get(id);
        rendererProbe.feed({ ...frame, sceneId: id, visible, background: document.hidden || Boolean(frame.background) });
      },
      onVisibility(value, now = performance.now()) {
        if (disposed) return;
        const visible = typeof value === 'object' && value !== null ? Boolean(value.visible) : Boolean(value);
        const timestamp = typeof value === 'object' && value !== null ? value.now ?? now : now;
        const previous = sceneVisibility.get(id);
        sceneVisibility.set(id, visible);
        if (active) {
          rendererProbe.setVisibility(id, visible, timestamp, { background: document.hidden });
          if (previous !== visible) diagnostics.visibilityTransitions.push({
            now: timestamp, sinceStartMs: timestamp - startNow,
            sceneId: id, from: previous, to: visible, kind: 'scene',
            ...diagnosticContext(id),
          });
        }
      },
    });
    sceneCallbacks.set(id, handlers);
    return handlers;
  }

  function onDocumentVisibility() {
    if (!active) return;
    const now = performance.now();
    previousPageFrame = null;
    diagnostics.visibilityTransitions.push({
      now, sinceStartMs: now - startNow, sceneId: 'page', kind: 'document',
      to: !document.hidden, ...diagnosticContext(),
    });
    pageProbe.setVisibility('page', !document.hidden, now, { background: document.hidden });
    for (const [id, visible] of sceneVisibility) {
      rendererProbe.setVisibility(id, visible, now, { background: document.hidden });
    }
  }

  function pageTick(now) {
    pageFrame = 0;
    if (!active || disposed) return;
    if (!document.hidden && previousPageFrame !== null && now - previousPageFrame > 50) {
      diagnostics.pageLongFrames.push({
        now, sinceStartMs: now - startNow, intervalMs: now - previousPageFrame,
        previousFrameAt: previousPageFrame, ...diagnosticContext(),
      });
    }
    previousPageFrame = document.hidden ? null : now;
    pageProbe.feed({ now, sceneId: 'page', phase: scenario, renderMs: null, visible: !document.hidden, background: document.hidden });
    pageFrame = requestAnimationFrame(pageTick);
  }

  function scrollTick(now) {
    scrollFrame = 0;
    if (!active || disposed) return;
    // Two cosine cycles over 20 s: continuous velocity at both ends, no repeated
    // native smooth-scroll cancellation. This driver is separate from pageTick.
    const progress = Math.min(1, Math.max(0, (now - startNow) / CAPTURE_MS));
    const top = maxScroll * (.5 - .5 * Math.cos(progress * Math.PI * 4));
    if (!document.hidden) window.scrollTo({ top, left: 0, behavior: 'instant' });
    if (progress < 1) scrollFrame = requestAnimationFrame(scrollTick);
  }

  function clearScheduling() {
    clearTimeout(countdownTimer);
    clearTimeout(stopTimer);
    cancelAnimationFrame(pageFrame);
    cancelAnimationFrame(scrollFrame);
    countdownTimer = stopTimer = pageFrame = scrollFrame = 0;
  }

  const label = key => ({ manual: '手动交互', scroll: '滚动往返', hold: '持续按压' })[key] || key;
  const grade = state => ({ pass: '通过', fail: '未通过', insufficient: '证据不足' })[state] || state;
  const number = value => Number.isFinite(value) ? value.toFixed(2) : '—';

  function renderReport(report) {
    const lines = [`场景：${label(report.scenario)}${report.aborted ? '（提前停止）' : ''}`];
    if (report.viewportChanged) lines.push('视口采样中变化，本轮不用于前后比较。');
    const format = (name, result) => {
      lines.push(`${name}：${grade(result.gate.status)} · ${result.sampleCount} 帧 · ${(result.durationMs / 1000).toFixed(1)} 秒`);
      lines.push(`  帧间隔 p95 ${number(result.intervalMs.p95)} / p99 ${number(result.intervalMs.p99)} / 最长 ${number(result.intervalMs.max)} 毫秒`);
      lines.push(`  超预算帧 ${result.lateFrames} · >50 毫秒 ${result.stallsOver50Ms}`);
      if (result.tailGapMs !== null && result.tailGapMs > 50) lines.push(`  仍可见但已 ${number(result.tailGapMs)} 毫秒未收到下一帧`);
      if (result.renderMs.count) lines.push(`  渲染耗时 p95 ${number(result.renderMs.p95)} 毫秒`);
    };
    for (const [id, result] of Object.entries(report.renderer.scenes)) format(`渲染器 ${id}`, result);
    if (!Object.keys(report.renderer.scenes).length) lines.push('渲染器：未采到样本，不能判定通过');
    if (report.page.scenes.page) format('页面', report.page.scenes.page);
    else lines.push('页面：未采到样本');
    if (report.missingSceneIds.length) lines.push(`未采到的已注册场景：${report.missingSceneIds.join('、')}`);
    lines.push('帧指标通过后仍需检查拖动、惯性与画面连续性。');
    summary.textContent = lines.join('\n');
    // Full, detached JSON is written once after capture. No expensive report,
    // quantile sorting, or JSON serialization runs inside the sampled frame loop.
    rawReport.textContent = JSON.stringify(report, null, 2);
  }

  function finish(aborted = false) {
    // Capture the cutoff before UI writes, sorting, or JSON serialization can
    // introduce their own delay. It also exposes a renderer that stopped RAF.
    const finishedNow = performance.now();
    const hadStarted = active;
    active = pending = false;
    endDiagnostics(finishedNow);
    clearScheduling();
    setBusy(false);
    heading.textContent = '流畅度验收';
    if (!hadStarted) {
      status.textContent = '已取消倒计时。';
      return;
    }
    diagnostics.viewportEnd = { now: finishedNow, ...viewport() };
    if (!sameViewport(diagnostics.viewportStart, diagnostics.viewportEnd)) diagnostics.viewportChanged = true;
    const renderer = rendererProbe.report({ now: finishedNow });
    const page = pageProbe.report({ now: finishedNow });
    const sampledSceneIds = Object.keys(renderer.scenes).filter(id => renderer.scenes[id].sampleCount > 0);
    lastReport = {
      schemaVersion: 1, scenario, scenarioLabel: label(scenario), aborted,
      startedAt, finishedAt: new Date().toISOString(), wallDurationMs: finishedNow - startNow,
      requestedDurationMs: CAPTURE_MS, countdownMs: COUNTDOWN_MS,
      pageUrl: location.origin + location.pathname,
      registeredSceneIds: [...sceneCallbacks.keys()], sampledSceneIds,
      missingSceneIds: [...sceneCallbacks.keys()].filter(id => !sampledSceneIds.includes(id)),
      scrollFixture: scenario === 'scroll' ? { maxScrollPx: maxScroll, cycles: 2, driver: 'independent-raf-cosine' } : null,
      pointerFixture: scenario === 'hold' ? 'manual-user-input-required' : null,
      viewportChanged: diagnostics.viewportChanged,
      overall: {
        status: diagnostics.viewportChanged ? 'invalid' : 'review-required',
        reasons: diagnostics.viewportChanged ? ['viewport-changed-during-capture'] : [],
        scope: 'Comparison validity only; original frame gates remain authoritative for each sampled scene.',
      },
      renderer, page, diagnostics,
    };
    renderReport(lastReport);
    status.textContent = aborted ? '采样提前停止；查看各场景证据是否足够。' : '采样结束。报告已生成；页面通过不代表未采到的渲染器通过。';
    panel.open = true;
  }

  function beginCapture() {
    countdownTimer = 0;
    if (!pending || disposed) return;
    pending = false;
    rendererProbe.reset();
    pageProbe.reset();
    startedAt = new Date().toISOString();
    startNow = performance.now();
    active = true;
    beginDiagnostics();
    // Initial state is carried into the session, including offscreen canvases.
    for (const [id, visible] of sceneVisibility) rendererProbe.setVisibility(id, visible, startNow, { background: document.hidden });
    pageProbe.setVisibility('page', !document.hidden, startNow, { background: document.hidden });
    heading.textContent = `正在验收：${label(scenario)}`;
    status.textContent = scenario === 'hold' ? '采样中：请持续按压或拖动陶坯，直到报告出现。' : '采样中：20 秒后自动生成报告。';
    pageFrame = requestAnimationFrame(pageTick);
    if (scenario === 'scroll') {
      maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      scrollFrame = requestAnimationFrame(scrollTick);
    }
    stopTimer = setTimeout(() => finish(false), CAPTURE_MS);
  }

  function start(nextScenario) {
    if (active || pending || disposed) return;
    scenario = nextScenario;
    pending = true;
    setBusy(true);
    heading.textContent = `2 秒后验收：${label(scenario)}`;
    status.textContent = scenario === 'scroll' ? '2 秒后开始上下往返滚动，请暂时不要手动滚动。' : '2 秒后开始；随后操作页面，采样期间不刷新报告。';
    panel.open = false;
    if (scenario === 'scroll') window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    countdownTimer = setTimeout(beginCapture, COUNTDOWN_MS);
  }

  function onPanelClick(event) {
    const button = event.target.closest('button');
    if (!button || !panel.contains(button) || button.disabled) return;
    if (button.dataset.scenario) start(button.dataset.scenario);
    else if (button.dataset.action === 'cancel') finish(true);
    else if (button.dataset.action === 'report') {
      if (lastReport) renderReport(lastReport);
      else status.textContent = '尚无报告。请先完成一次采样。';
    }
  }

  panel.addEventListener('click', onPanelClick);
  document.addEventListener('visibilitychange', onDocumentVisibility);
  window.addEventListener('resize', onViewportResize, { passive: true });
  return Object.freeze({
    callbacks,
    // Return the last completed report; never perturb an active capture.
    report: () => lastReport ? JSON.parse(JSON.stringify(lastReport)) : null,
    dispose() {
      if (disposed) return;
      disposed = true;
      active = pending = false;
      endDiagnostics(performance.now());
      clearScheduling();
      panel.removeEventListener('click', onPanelClick);
      document.removeEventListener('visibilitychange', onDocumentVisibility);
      window.removeEventListener('resize', onViewportResize);
      panel.remove();
      style.remove();
    },
  });
}




















/* 釉色与表面工艺独立：藏品只存稳定 ID，不存界面译名。 */
const FINISHES=Object.freeze([
 {id:'glossy',name:['光釉','Gloss'],color:'#dae5df',accent:'#ffffff',mode:0},
 {id:'matte',name:['哑釉','Matte'],color:'#b5b3a8',accent:'#cfcdc2',mode:1},
 {id:'speckle',name:['细斑釉','Speckled'],color:'#c8bea3',accent:'#68513b',mode:2},
 {id:'flow',name:['双色流釉','Two-tone flow'],color:'#286e61',accent:'#aac8a0',mode:3},
].map(item=>Object.freeze({...item,name:Object.freeze(item.name)})));

function getGlaze(id){return GLAZES.find(item=>item.id===id)||GLAZES[0];}
function getSurface(id){return FINISHES.find(item=>item.id===id)||FINISHES[0];}

/* 可在无 WebGL 环境下验证的材质规则。光泽滑杆始终在所选工艺范围内调节。 */
function materialFor(glazeId,surfaceId,finish=.72){
 const glaze=getGlaze(glazeId),surface=getSurface(surfaceId);
 const gloss=typeof finish==='number'&&Number.isFinite(finish)?Math.max(0,Math.min(1,finish)):.72;
 const base={color:glaze.color,accent:glaze.accent,mode:surface.mode,gloss,
  roughness:.36-gloss*.26,clearcoat:1,clearcoatRoughness:.32-gloss*.24,
  metalness:glaze.id==='iron'?.14:.025,bumpScale:.004,envMapIntensity:1.05};
 if(surface.id==='matte')return {...base,roughness:.87-gloss*.23,clearcoat:.05+gloss*.07,clearcoatRoughness:.65-gloss*.15,metalness:.005,bumpScale:.009,envMapIntensity:.75};
 if(surface.id==='speckle')return {...base,roughness:.52-gloss*.27,clearcoat:.55+gloss*.35,clearcoatRoughness:.37-gloss*.19,bumpScale:.0065,envMapIntensity:.95};
 if(surface.id==='flow')return {...base,roughness:.30-gloss*.21,clearcoat:1,clearcoatRoughness:.24-gloss*.17,bumpScale:.003,envMapIntensity:1.12};
 return base;
}

import * as THREE from './three.module.min.js';


/* 真正的可编辑旋转体，不使用预渲染器物图片。 */
function createStudio(canvas,callbacks={}){
 const P=window.Pottery,scene=new THREE.Scene(),filmCapture=callbacks.filmCapture===true,presentationOnly=callbacks.presentationOnly===true,animatedPreview=callbacks.animatedPreview===true,heroLaser=animatedPreview&&callbacks.heroLaser===true&&!!callbacks.sealUrl,heroCraft=heroLaser&&callbacks.heroCraft===true;
 const renderer=new THREE.WebGLRenderer({canvas,antialias:true,alpha:callbacks.transparentBackground===true,preserveDrawingBuffer:true,powerPreference:'high-performance'});
 // Use a smaller framebuffer on CPU-based WebGL, including cloud desktops.
 const gl=renderer.getContext(), debugRenderer=gl.getExtension('WEBGL_debug_renderer_info')
 const software=debugRenderer&&/swiftshader|llvmpipe|software/i.test(gl.getParameter(debugRenderer.UNMASKED_RENDERER_WEBGL))
 renderer.setPixelRatio(filmCapture?1:software?.72:Math.min(devicePixelRatio,1.8));renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=1.18;
 // 固定光源下的旋转体轮廓基本不变；重塑时再刷新阴影，避免每帧重复阴影通道。
 renderer.shadowMap.enabled=!software;renderer.shadowMap.type=THREE.PCFSoftShadowMap;renderer.shadowMap.autoUpdate=false;renderer.setClearColor(callbacks.background||'#eae8e1',callbacks.transparentBackground===true?0:1);
 const camera=new THREE.PerspectiveCamera(33,1,.05,60),look=new THREE.Vector3(0,1.67,0),raycaster=new THREE.Raycaster(),pointer=new THREE.Vector2();
 let sceneReady=false,drawing=false,needsRender=true,needsShadow=true,pendingHover=null;
 const entranceDuration=animatedPreview&&callbacks.presentationEntrance===true&&!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches?1:0;
 let entranceTime=0,presentationScale=1,baseCameraDistance=7.5,cameraDistance=baseCameraDistance*(entranceDuration?1.04:1);
 let values=P.profile(),kind='vase',phase='shape',glaze='jade',surface='glossy',finish=.72,rpm=0,targetRpm=18,angle=0,drag=null,orbit=.28,tilt=.24,visible=true,disposed=false,frame=0,elapsed=0,changed=true,hoverHeight=.55,brushRadius=.13;
 let presentationRotation=null,presentationOffset=0,lastFrameNow=null,renderedFrames=0;
 // 以浏览器给出的展示帧时间积分。不能用回调实际执行的墙钟：同一帧内的任务延迟
 // 会把稳定的 16.7ms 帧误算成 43ms / 0.5ms，产生视觉上的冲刺与补偿。
 function consumeFrameTime(now){
  const valid=Number.isFinite(now),rawDt=valid&&lastFrameNow!==null?Math.max(0,(now-lastFrameNow)/1000):0;
  if(valid&&(lastFrameNow===null||now>=lastFrameNow))lastFrameNow=now;
  return {dt:Math.min(rawDt,.1),rawDt};
 }
 const resetFrameClock=()=>{lastFrameNow=null;};
 document.addEventListener?.('visibilitychange',resetFrameClock);
 // 静态预览按需绘制；动态首页与工作台保留连续物理时钟。
 function invalidate(shadow=false){needsRender=true;needsShadow ||= shadow;if(!filmCapture&&presentationOnly&&sceneReady&&visible&&!disposed&&!drawing&&!frame)frame=requestAnimationFrame(draw);}
 const H=()=>kind==='bowl'?1.78:P.HEIGHT;
 const setCamera=()=>{camera.position.set(Math.sin(orbit)*cameraDistance,1.67+Math.sin(tilt)*cameraDistance,Math.cos(orbit)*cameraDistance);camera.lookAt(look);invalidate();};setCamera();
 const room=new THREE.Scene();room.background=new THREE.Color('#7f827a');
 const walls=new THREE.Mesh(new THREE.BoxGeometry(30,20,30),new THREE.MeshBasicMaterial({color:'#303b37',side:THREE.BackSide}));room.add(walls);
 function softbox(p,s,color,power){const m=new THREE.Mesh(new THREE.PlaneGeometry(...s),new THREE.MeshBasicMaterial({color:new THREE.Color(color).multiplyScalar(power),side:THREE.DoubleSide}));m.position.set(...p);m.lookAt(0,1,0);room.add(m);}
 // 首页用一主一辅的竖向反光保留釉色，工作台与其他预览保持既有灯光。
 const heroLighting=animatedPreview&&callbacks.heroLighting===true;
 // 刻印首页略收敛瓶肩固定条灯，保留真实扫描头的局部亮度层级。
 softbox([-4,5,4],heroLighting?[1,6.5]:[3,7],'#fff3dd',heroLaser?2.6:heroLighting?3.5:5);
 softbox([5,4,2],heroLighting?[.5,5.5]:[1.4,6],'#eff9ff',heroLaser?1.4:heroLighting?1.8:4);
 softbox([0,7,-1],heroLighting?[3,.8]:[6,3],'#ffffff',heroLaser?.8:heroLighting?1:3);
 softbox([-4,2,-4],[2,5],'#d5e6de',2);softbox([3,1,-5],[1,5],'#d7d0bb',2);
 const pmrem=new THREE.PMREMGenerator(renderer),env=pmrem.fromScene(room,.025);scene.environment=env.texture;pmrem.dispose();
 scene.add(new THREE.HemisphereLight('#fff8eb','#879182',1.1));
 const key=new THREE.DirectionalLight('#ffedda',2.5);key.position.set(-3.5,6,4);key.castShadow=!software;key.shadow.mapSize.set(1024,1024);key.shadow.camera.left=-5;key.shadow.camera.right=5;key.shadow.camera.top=5;key.shadow.camera.bottom=-5;key.shadow.normalBias=.025;key.shadow.bias=-.0002;key.shadow.radius=8;key.shadow.blurSamples=12;scene.add(key);
 const fill=new THREE.DirectionalLight('#d4e9ec',1.5);fill.position.set(3,3,-2);scene.add(fill);
 function material(color,metalness,roughness){return new THREE.MeshStandardMaterial({color,metalness,roughness,envMapIntensity:1.2});}
 function mesh(geometry,mat,parent=scene,pos=[0,0,0]){const m=new THREE.Mesh(geometry,mat);m.position.set(...pos);m.castShadow=true;m.receiveShadow=true;parent.add(m);return m;}
 const heroPlatform=animatedPreview&&callbacks.heroPlatform===true;
 const chrome=material(heroPlatform?'#59625f':'#9aa5a3',.96,heroPlatform?.3:.23),dark=material(heroPlatform?'#18201e':'#28352f',.85,heroPlatform?.4:.3),brass=material('#b09968',.88,.3),rubber=material('#2e3932',.05,.85);
 const body=new THREE.Group();scene.add(body);
 function lathe(points,mat,parent=body){return mesh(new THREE.LatheGeometry(points.map(p=>new THREE.Vector2(...p)),160),mat,parent);}
 lathe([[0,.10],[1.05,.10],[1.17,.13],[1.22,.19],[1.22,.29],[1.19,.33],[0,.33]],dark);
 lathe([[0,.32],[1.20,.32],[1.25,.34],[1.26,.38],[1.23,.42],[0,.42]],chrome);
 lathe([[1.21,.20],[1.224,.20],[1.224,.245],[1.21,.245]],brass);
 const rotor=new THREE.Group();body.add(rotor);
 function updatePresentationRotation(){rotor.rotation.y=animatedPreview?(presentationRotation??angle+presentationOffset):angle;canvas.dataset.presentationAngle=rotor.rotation.y.toFixed(5);}
 updatePresentationRotation();
 lathe([[0,.41],[1.30,.41],[1.355,.435],[1.355,.47],[1.33,.49],[0,.49]],chrome,rotor);
 // 刻度直接贴在盘面，避免细小悬浮几何的闪烁。唯一的金色零位随真实转角运动。
 const dialCanvas=document.createElement('canvas');dialCanvas.width=dialCanvas.height=1024;
 const dg=dialCanvas.getContext('2d');dg.fillStyle=heroPlatform?'#242c29':'#b4b8ac';dg.fillRect(0,0,1024,1024);dg.translate(512,512);
 dg.strokeStyle=heroPlatform?'#59645d':'#9aa397';dg.lineWidth=2;dg.beginPath();dg.arc(0,0,475,0,Math.PI*2);dg.stroke();
 for(let i=0;i<60;i++){const a=i/60*Math.PI*2,major=i%5===0;dg.save();dg.rotate(a);dg.strokeStyle=heroPlatform?(major?'#b7b8a2':'#66766c'):(major?'#596b59':'#82917e');dg.lineWidth=major?5:3;dg.beginPath();dg.moveTo(0,-468);dg.lineTo(0,major?-433:-450);dg.stroke();dg.restore();}
 for(const degrees of [0,90,180,270]){dg.save();dg.rotate(degrees*Math.PI/180);dg.fillStyle=heroPlatform?'#899b8c':'#63735f';dg.font='25px monospace';dg.textAlign='center';dg.textBaseline='middle';dg.fillText(String(degrees).padStart(3,'0'),0,-401);dg.restore();}
 dg.save();dg.rotate(.18);dg.strokeStyle=heroPlatform?'#d5ac62':'#ac7842';dg.lineWidth=13;dg.beginPath();dg.moveTo(0,-475);dg.lineTo(0,-335);dg.stroke();dg.fillStyle=heroPlatform?'#bc914f':'#745b36';dg.beginPath();dg.arc(0,-345,10,0,Math.PI*2);dg.fill();dg.restore();
 // 三个不等距的小定位孔进一步打破圆周对称，保持盘面简洁。
 for(const a of [.8,2.7,4.5]){dg.fillStyle=heroPlatform?'#122019':'#6e7c68';dg.beginPath();dg.arc(Math.sin(a)*370,Math.cos(a)*370,6,0,Math.PI*2);dg.fill();}
 const dialTexture=new THREE.CanvasTexture(dialCanvas);dialTexture.colorSpace=THREE.SRGBColorSpace;dialTexture.anisotropy=Math.min(8,renderer.capabilities.getMaxAnisotropy());
 const discMaterial=new THREE.MeshStandardMaterial({map:dialTexture,color:'#ffffff',metalness:heroPlatform?.42:.57,roughness:heroPlatform?.43:.36,envMapIntensity:heroPlatform?.75:1.05});
 const disc=mesh(new THREE.CylinderGeometry(1.30,1.30,.012,160),[chrome,discMaterial,chrome],rotor,[0,.495,0]);disc.receiveShadow=false;
 const dummy=new THREE.Object3D();
 // 固定在底座上的指针不随盘面转动，给加速、惯性滑行和完全停转一个可见参照。
 const pointerShape=new THREE.Shape();pointerShape.moveTo(-.045,1.43);pointerShape.lineTo(.045,1.43);pointerShape.lineTo(0,1.28);pointerShape.closePath();
 const pointerGeometry=new THREE.ExtrudeGeometry(pointerShape,{depth:.012,bevelEnabled:true,bevelSize:.004,bevelThickness:.003,bevelSegments:2});pointerGeometry.rotateX(Math.PI/2);
 const fixedPointer=mesh(pointerGeometry,brass,body,[0,.535,0]);fixedPointer.rotation.y=.28;fixedPointer.castShadow=false;
 const grooveGeo=new THREE.BoxGeometry(.008,.055,.012),grooves=new THREE.InstancedMesh(grooveGeo,dark,160);
 for(let i=0;i<160;i++){const a=i/160*Math.PI*2;dummy.position.set(Math.sin(a)*1.222,.275,Math.cos(a)*1.222);dummy.rotation.set(0,a,0);dummy.scale.set(1,1,1);dummy.updateMatrix();grooves.setMatrixAt(i,dummy.matrix);}body.add(grooves);
 for(const a of [.2,2.3,4.4])mesh(new THREE.CylinderGeometry(.12,.14,.13,24),rubber,body,[Math.sin(a)*.88,.075,Math.cos(a)*.88]);
 const plateCanvas=document.createElement('canvas');plateCanvas.width=768;plateCanvas.height=128;const pg=plateCanvas.getContext('2d');pg.fillStyle='#29372f';pg.fillRect(0,0,768,128);pg.fillStyle='#b7c4b0';pg.font='20px monospace';pg.textAlign='center';pg.fillText('W H E E L  &  C L A Y',384,58);pg.font='13px monospace';pg.fillStyle='#82947e';pg.fillText('0 0 1  /  W C',384,94);
 const plateTex=new THREE.CanvasTexture(plateCanvas);plateTex.colorSpace=THREE.SRGBColorSpace;
 const plate=mesh(new THREE.PlaneGeometry(.66,.11),new THREE.MeshStandardMaterial({map:plateTex,roughness:.5,metalness:.5}),body,[.04,.205,1.224]);
 const noiseCanvas=document.createElement('canvas');noiseCanvas.width=512;noiseCanvas.height=1024;const ng=noiseCanvas.getContext('2d'),pixels=ng.createImageData(512,1024);let seed=1709;
 const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
 for(let y=0;y<1024;y++)for(let x=0;x<512;x++){const index=(y*512+x)*4,v=150+rand()*60+Math.sin(y*.8)*9;pixels.data[index]=pixels.data[index+1]=pixels.data[index+2]=v;pixels.data[index+3]=255;}ng.putImageData(pixels,0,0);
 const bump=new THREE.CanvasTexture(noiseCanvas);bump.wrapS=THREE.RepeatWrapping;bump.anisotropy=Math.min(8,renderer.capabilities.getMaxAnisotropy());
 const clay=new THREE.MeshPhysicalMaterial({color:'#906f54',roughness:.43,metalness:0,clearcoat:.18,clearcoatRoughness:.35,bumpMap:bump,bumpScale:.007,envMapIntensity:.55,side:THREE.FrontSide});
 const ceramic=new THREE.MeshPhysicalMaterial({color:'#276f62',roughness:.15,metalness:.04,clearcoat:1,clearcoatRoughness:.11,bumpMap:bump,bumpScale:.004,envMapIntensity:1.05,side:THREE.FrontSide});
 // 纹理锁在陶器局部坐标：釉色与陶轮印记会绕到侧面、背面，不能靠静止高光假装旋转。
 const surfaceHeight={value:P.HEIGHT},surfaceMode={value:0},glazeAccent={value:new THREE.Color(getGlaze(glaze).accent)};
 // 只在首页显影中使用片元遮罩；数值更新不会重建器形或触发阴影重算。
 const heroReveal=animatedPreview&&callbacks.heroReveal===true,glazeReveal={value:1};canvas.dataset.glazeReveal='1.0000';
 // 陶轮印记使用透明 SVG。
 let resolveFilmAsset,rejectFilmAsset;
 const filmAssetsReady=filmCapture&&callbacks.sealUrl?new Promise((resolve,reject)=>{resolveFilmAsset=resolve;rejectFilmAsset=reject;}):Promise.resolve();
 const brandSeal=callbacks.sealUrl?new THREE.TextureLoader().load(callbacks.sealUrl,()=>{invalidate();resolveFilmAsset?.();},undefined,filmCapture?error=>rejectFilmAsset?.(error):undefined):null;
 const laserProgress={value:1},laserActive={value:0},laserPixelRatio={value:renderer.getPixelRatio()};
 canvas.dataset.laserProgress='1.0000';canvas.dataset.laserActive='false';
 function turningSurface(mat,glazed){const revealEnabled=glazed&&heroReveal,laserEnabled=glazed&&heroLaser;mat.onBeforeCompile=shader=>{
  shader.uniforms.potteryHeight=surfaceHeight;
  if(brandSeal)shader.uniforms.potterySeal={value:brandSeal};
  if(glazed){shader.uniforms.potterySurface=surfaceMode;shader.uniforms.potteryAccent=glazeAccent;}
  if(revealEnabled){shader.uniforms.potteryGlazeReveal=glazeReveal;shader.uniforms.potteryClayColor={value:clay.color};}
  if(laserEnabled){shader.uniforms.potteryLaserProgress=laserProgress;shader.uniforms.potteryLaserActive=laserActive;shader.uniforms.potteryLaserPixelRatio=laserPixelRatio;}
  shader.vertexShader=shader.vertexShader.replace('#include <common>','#include <common>\nvarying vec2 potteryUV;\nvarying float potteryY;\nuniform float potteryHeight;').replace('#include <begin_vertex>','#include <begin_vertex>\npotteryUV=uv;\npotteryY=position.y/potteryHeight;');
  shader.fragmentShader=shader.fragmentShader.replace('#include <common>','#include <common>\nvarying vec2 potteryUV;\nvarying float potteryY;'+(brandSeal?'\nuniform sampler2D potterySeal;':'')+(glazed?'\nuniform float potterySurface;\nuniform vec3 potteryAccent;':'')+(revealEnabled?'\nuniform float potteryGlazeReveal;\nuniform vec3 potteryClayColor;':'')+(laserEnabled?'\nuniform float potteryLaserProgress;\nuniform float potteryLaserActive;\nuniform float potteryLaserPixelRatio;':'')).replace('#include <color_fragment>',`#include <color_fragment>
   float theta=potteryUV.x*6.2831853;
   float clayFlow=sin(theta*3.0+sin(potteryY*7.0)*0.9)*0.6+sin(theta*5.0-potteryY*9.0)*0.4;
   diffuseColor.rgb*=1.0+clayFlow*${glazed?'0.13':'0.085'};
   ${glazed?`
   float mineralSpot=0.0;
   float glazeEdge=0.0;
   if(potterySurface>1.5&&potterySurface<2.5){
    // 稀疏矿物颗粒在整格内随机分布；邻格采样避免越界颗粒被切成规则方阵。
    // 圆周 92 个完整周期，首尾接缝连续；斑点位置与陶器一起旋转。
    vec2 grain=vec2(potteryUV.x*92.0,potteryY*62.0);
    for(int gy=-1;gy<=1;gy++)for(int gx=-1;gx<=1;gx++){
     vec2 neighbor=vec2(float(gx),float(gy));
     vec2 rawCell=floor(grain)+neighbor;
     vec2 cell=vec2(mod(rawCell.x,92.0),rawCell.y);
     vec2 jitter=fract(sin(vec2(dot(cell,vec2(127.1,311.7)),dot(cell,vec2(269.5,183.3))))*43758.5453);
     float mineral=fract(sin(dot(cell,vec2(41.7,83.1)))*17538.239);
     float sizeSeed=fract(jitter.x*31.71+jitter.y*17.13);
     float grainRadius=0.055+pow(sizeSeed,1.4)*0.275;
     vec2 grainOffset=(fract(grain)-neighbor-jitter)*vec2(0.8+jitter.x*0.6,1.2-jitter.x*0.4);
     float spot=(1.0-smoothstep(grainRadius*0.5,grainRadius,length(grainOffset)))*step(0.54,mineral);
     mineralSpot=max(mineralSpot,spot*(0.65+sizeSeed*0.35));
    }
    vec3 mineralColor=mix(vec3(0.035,0.019,0.011),potteryAccent*0.16,0.35);
    diffuseColor.rgb=mix(diffuseColor.rgb,mineralColor,mineralSpot*0.82);
   }
   if(potterySurface>2.5){
    // 第二层釉从口沿向下流，长短不同的垂釉不会变成环形贴图。
    float longDrip=pow(max(0.0,sin(theta*3.0+${heroCraft?'3.1':'0.8'})),14.0);
    float shortDrip=pow(max(0.0,sin(theta*7.0+${heroCraft?'1.4':'-0.6'})),10.0);
    float edgeHeight=0.62+sin(theta*5.0)*0.025-longDrip*0.19-shortDrip*0.07;
    float topGlaze=smoothstep(edgeHeight-0.014,edgeHeight+0.025,potteryY);
    glazeEdge=1.0-smoothstep(0.0,0.025,abs(potteryY-edgeHeight));
    diffuseColor.rgb=mix(diffuseColor.rgb,potteryAccent*(1.0+clayFlow*0.10),topGlaze*0.96);
    diffuseColor.rgb*=1.0-glazeEdge*0.13;
   }
   `:''}
   float dx=potteryUV.x-0.04;dx-=floor(dx+0.5);
   vec2 seal=vec2(dx*70.0,(potteryY-0.34)*34.0);
   float pad=1.0-smoothstep(0.57,0.66,length((seal-vec2(0.0,-0.22))*vec2(1.0,1.3)));
   float toeA=1.0-smoothstep(0.17,0.23,length(seal-vec2(-0.47,0.35)));
   float toeB=1.0-smoothstep(0.18,0.24,length(seal-vec2(0.0,0.58)));
   float toeC=1.0-smoothstep(0.17,0.23,length(seal-vec2(0.47,0.35)));
   ${brandSeal?`vec2 brandUV=${laserEnabled?'vec2(dx*4.4+0.5,(potteryY-0.47)*3.0+0.5)':'vec2(dx*11.0+0.5,(potteryY-0.32)*7.3+0.5)'};
   float stamp=texture2D(potterySeal,clamp(brandUV,0.0,1.0)).a*step(0.0,brandUV.x)*step(brandUV.x,1.0)*step(0.0,brandUV.y)*step(brandUV.y,1.0);`:'float stamp=max(pad,max(toeA,max(toeB,toeC)))*(1.0-step(0.50,potteryUV.y));'}
   ${laserEnabled?`
   // 40 行蛇形路径从上向下。当前行只有扫过的部分留下金属刻痕，非整块淡入。
   float laserRow=min(39.0,floor(clamp(1.0-brandUV.y,0.0,1.0)*40.0));
   float laserDirection=mod(laserRow,2.0);
   float laserPath=(laserRow+mix(clamp(brandUV.x,0.0,1.0),1.0-clamp(brandUV.x,0.0,1.0),laserDirection))/40.0;
   float engraved=potteryLaserProgress>=1.0?1.0:(potteryLaserProgress<=0.0?0.0:1.0-smoothstep(potteryLaserProgress-0.0003,potteryLaserProgress+0.0003,laserPath));
   stamp*=engraved;
   vec3 engravingGold=vec3(0.92,0.78,0.53)*(0.98+0.02*cos(brandUV.y*251.3274));
   diffuseColor.rgb=mix(diffuseColor.rgb,engravingGold,stamp*0.96);
   float laserSweep=min(potteryLaserProgress*40.0,39.99999);
   float laserHeadRow=floor(laserSweep);
   float laserHeadX=mix(fract(laserSweep),1.0-fract(laserSweep),mod(laserHeadRow,2.0));
   float laserHeadY=1.0-(laserHeadRow+0.5)/40.0;
   float laserBehind=(laserHeadX-brandUV.x)*(1.0-2.0*mod(laserHeadRow,2.0));
   float laserDy=brandUV.y-laserHeadY;
   float laserBounds=step(0.0,brandUV.x)*step(brandUV.x,1.0)*step(0.0,brandUV.y)*step(brandUV.y,1.0);
   float laserOn=potteryLaserActive*(1.0-step(1.0,potteryLaserProgress))*laserBounds;
   float laserTail=step(0.0,laserBehind)*(1.0-smoothstep(0.18,0.29,laserBehind));
   float laserCore=exp(-pow(laserDy/0.0024,2.0))*laserTail*exp(-max(0.0,laserBehind)*5.0);
   float laserHalo=exp(-pow(laserDy/0.017,2.0))*laserTail*exp(-max(0.0,laserBehind)*7.0);
   // 用屏幕导数维持约 5–6 CSS px 的圆形光头，不能被瓶腹投影压成一段横线。
   vec2 laserPixel=max(vec2(length(vec2(dFdx(brandUV.x),dFdy(brandUV.x))),length(vec2(dFdx(brandUV.y),dFdy(brandUV.y))))*potteryLaserPixelRatio,vec2(0.00001));
   vec2 laserHeadOffset=vec2(brandUV.x-laserHeadX,laserDy)/laserPixel;
   float laserHeadDistance=length(laserHeadOffset);
   float laserHead=1.0-smoothstep(1.7,3.0,laserHeadDistance);
   float laserWarmHalo=exp(-pow(laserHeadDistance/5.5,2.0));
   `:`diffuseColor.rgb=mix(diffuseColor.rgb,${glazed?'vec3(0.46,0.34,0.18)':'diffuseColor.rgb*0.48'},stamp*${glazed?'0.82':'0.60'});`}
   ${revealEnabled?`
   ${heroCraft?`
   // 从口沿下行的流釉前沿；长短垂釉随进度生长再收拢，首尾均越过完整内外壁。
   float revealFlow=sin(potteryGlazeReveal*3.1415927);
   float revealLongDrip=pow(max(0.0,sin(theta*3.0+3.1)),14.0);
   float revealShortDrip=pow(max(0.0,sin(theta*7.0+1.4)),10.0);
   float glazeFront=mix(1.10,-0.08,potteryGlazeReveal)+revealFlow*(sin(theta*5.0)*0.012-revealLongDrip*0.20-revealShortDrip*0.075);
   float glazeCoverage=potteryGlazeReveal>=1.0?1.0:(potteryGlazeReveal<=0.0?0.0:smoothstep(glazeFront-0.025,glazeFront+0.025,potteryY));`:`
   // 釉线在局部坐标里微曲，随器物一起旋转；边界越过整段内外壁后精确恢复原釉面。
   float glazeFront=mix(-0.07,1.11,potteryGlazeReveal)+sin(theta*2.0+0.4)*0.018+sin(theta*5.0-potteryY*2.0)*0.009;
   float glazeCoverage=potteryGlazeReveal>=1.0?1.0:(potteryGlazeReveal<=0.0?0.0:1.0-smoothstep(glazeFront-0.025,glazeFront+0.025,potteryY));`}
   vec3 unglazedColor=potteryClayColor*(1.0+clayFlow*0.085);
   unglazedColor=mix(unglazedColor,unglazedColor*0.48,stamp*0.60);
   diffuseColor.rgb=mix(unglazedColor,diffuseColor.rgb,glazeCoverage);`:''}
  `);
  shader.fragmentShader=shader.fragmentShader.replace('#include <roughnessmap_fragment>',`#include <roughnessmap_fragment>
   roughnessFactor=clamp(roughnessFactor*(1.0+clayFlow*${glazed?'0.35':'0.18'}),0.06,1.0);
   ${glazed?'roughnessFactor=clamp(roughnessFactor+mineralSpot*0.20+glazeEdge*0.08,0.06,1.0);':''}
   ${revealEnabled?'roughnessFactor=mix(0.5*(1.0+clayFlow*0.18),roughnessFactor,glazeCoverage);':''}
   ${laserEnabled?`roughnessFactor=mix(roughnessFactor,0.30+0.015*cos(brandUV.y*251.3274),stamp${revealEnabled?'*glazeCoverage':''});`:''}
  `);
  if(revealEnabled)shader.fragmentShader=shader.fragmentShader.replace('#include <metalnessmap_fragment>',`#include <metalnessmap_fragment>
   metalnessFactor*=glazeCoverage;
  `).replace('#include <lights_physical_fragment>',`#include <lights_physical_fragment>
   #ifdef USE_CLEARCOAT
    material.clearcoat=mix(0.18,material.clearcoat,glazeCoverage);
    material.clearcoatRoughness=mix(0.35,material.clearcoatRoughness,glazeCoverage);
   #endif
  `);
  if(laserEnabled)shader.fragmentShader=shader.fragmentShader.replace('#include <metalnessmap_fragment>',`#include <metalnessmap_fragment>
   metalnessFactor=mix(metalnessFactor,0.60,stamp${revealEnabled?'*glazeCoverage':''});
  `).replace('#include <emissivemap_fragment>',`#include <emissivemap_fragment>
   totalEmissiveRadiance+=laserOn${revealEnabled?'*glazeCoverage':''}*(vec3(1.0,0.93,0.76)*laserCore*2.7+vec3(0.38,0.85,1.0)*laserHalo*0.40+vec3(1.0,0.53,0.16)*laserWarmHalo*0.90+vec3(1.0,0.98,0.90)*laserHead*5.5);
  `).replace('#include <lights_physical_fragment>',`#include <lights_physical_fragment>
   #ifdef USE_CLEARCOAT
    material.clearcoat=mix(material.clearcoat,0.14,stamp${revealEnabled?'*glazeCoverage':''});
   #endif
  `);
 };mat.customProgramCacheKey=()=>(glazed?'wheel-clay-glaze-surfaces-v3-local':'wheel-clay-earth-motion-v2')+(brandSeal?'-studio-seal':'')+(revealEnabled?heroCraft?'-hero-reveal-craft-v1':'-hero-reveal-v1':'')+(laserEnabled?'-hero-laser-v1':'');}
 turningSurface(clay,false);turningSurface(ceramic,true);
 // 小幅首页预览减少圆周细分；纵向塑形精度与工作台网格保持不变。
 const SEG=animatedPreview?96:144,RINGS=P.COUNT*2+10,positions=new Float32Array(RINGS*(SEG+1)*3),uv=new Float32Array(RINGS*(SEG+1)*2),indices=[];
 const sinAngle=new Float64Array(SEG+1),cosAngle=new Float64Array(SEG+1),sinTriple=new Float64Array(SEG+1),cosTriple=new Float64Array(SEG+1);
 for(let j=0;j<=SEG;j++){const a=j/SEG*Math.PI*2;sinAngle[j]=Math.sin(a);cosAngle[j]=Math.cos(a);sinTriple[j]=Math.sin(a*3);cosTriple[j]=Math.cos(a*3);}
 for(let row=0;row<RINGS;row++)for(let j=0;j<=SEG;j++){const at=row*(SEG+1)+j;uv[at*2]=j/SEG;uv[at*2+1]=P.clamp((row-3)/(P.COUNT-1),0,1);if(row<RINGS-1&&j<SEG){const next=at+SEG+1;indices.push(at,at+1,next,next,at+1,next+1);}}
 const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.BufferAttribute(positions,3));geometry.setAttribute('uv',new THREE.BufferAttribute(uv,2));geometry.setIndex(indices);
 const pot=mesh(geometry,clay,rotor,[0,.51,0]);
 canvas.dataset.presentationHeight='1.0000';
 let targetActive=false;
 const targetGuide=new THREE.LineSegments(new THREE.BufferGeometry(),new THREE.LineDashedMaterial({color:'#866130',dashSize:.04,gapSize:.03,transparent:true,opacity:.95,depthTest:false,toneMapped:false}));targetGuide.visible=false;targetGuide.renderOrder=6;scene.add(targetGuide);
 function setTarget(profile){invalidate();targetActive=!!profile;targetGuide.visible=targetActive&&phase==='shape';if(!profile)return;const points=[];for(const sign of [-1,1])for(const offset of [-.004,0,.004])for(let i=0;i<P.COUNT-1;i++){points.push(new THREE.Vector3(sign*profile[i]+offset,.555+i/(P.COUNT-1)*P.HEIGHT,0),new THREE.Vector3(sign*profile[i+1]+offset,.555+(i+1)/(P.COUNT-1)*P.HEIGHT,0));}targetGuide.geometry.dispose();targetGuide.geometry=new THREE.BufferGeometry().setFromPoints(points);targetGuide.computeLineDistances();}
 const scratches=new Float32Array(P.COUNT);
 function radiusAt(h){const n=P.clamp(h,0,1)*(P.COUNT-1),i=Math.min(P.COUNT-2,Math.floor(n)),u=n-i;return values[i]*(1-u)+values[i+1]*u;}
 function rebuild(){
  const height=H();surfaceHeight.value=height;
  // 从外底向上，圆唇翻入内壁，再闭合内底。
  const cross=[];cross.push([0,0],[values[0]-.05,0],[values[0],.026]);
  for(let i=0;i<P.COUNT;i++)cross.push([values[i],.045+i/(P.COUNT-1)*height]);
  const top=values[P.COUNT-1],wall=.055;
  for(let i=1;i<=5;i++){const a=i/5*Math.PI;cross.push([top-wall/2+Math.cos(a)*wall/2,height+.045+Math.sin(a)*wall/2]);}
  for(let i=P.COUNT-2;i>=0;i--)cross.push([Math.max(.08,values[i]-.07),.13+i/(P.COUNT-1)*(height-.085)]);
  cross.push([0,.13]);
  while(cross.length<RINGS)cross.push([0,.13]);
  for(let row=0;row<RINGS;row++){
   const [base,y]=cross[row],h=P.clamp((y-.045)/height,0,1),n=Math.min(P.COUNT-1,Math.round(h*(P.COUNT-1))),ridge=(row>2&&row<3+P.COUNT)?Math.sin(h*110)*(.00012+scratches[n]*.00015):0;
   const sinHeight=Math.sin(h*7),cosHeight=Math.cos(h*7);
   for(let j=0;j<=SEG;j++){const at=(row*(SEG+1)+j)*3,r=base>0?base+ridge+(sinTriple[j]*cosHeight+cosTriple[j]*sinHeight)*.0015:0;positions[at]=sinAngle[j]*r;positions[at+1]=y;positions[at+2]=cosAngle[j]*r;}
  }
  geometry.attributes.position.needsUpdate=true;geometry.computeVertexNormals();geometry.computeBoundingSphere();geometry.computeBoundingBox();changed=false;
 }
 // 接触阴影 + 自然投影，避免器物漂浮。
 const floor=mesh(new THREE.PlaneGeometry(200,200),new THREE.ShadowMaterial({opacity:.055}),scene,[0,0,0]);floor.rotation.x=-Math.PI/2;floor.castShadow=false;
 const shadowCanvas=document.createElement('canvas');shadowCanvas.width=shadowCanvas.height=256;const sg=shadowCanvas.getContext('2d'),gradient=sg.createRadialGradient(128,128,5,128,128,128);gradient.addColorStop(0,'rgba(40,49,38,.33)');gradient.addColorStop(.45,'rgba(40,49,38,.18)');gradient.addColorStop(1,'rgba(40,49,38,0)');sg.fillStyle=gradient;sg.fillRect(0,0,256,256);
 const shadow=mesh(new THREE.PlaneGeometry(4.6,4.6),new THREE.MeshBasicMaterial({map:new THREE.CanvasTexture(shadowCanvas),transparent:true,depthWrite:false}),scene,[.12,.005,.15]);shadow.rotation.x=-Math.PI/2;shadow.castShadow=false;
 // 首页透明展台保留实体自身阴影，不画额外地面片，避免窄桌面窗口出现矩形裁边。
 if(heroLaser){floor.visible=false;shadow.visible=false;}
 const guideMat=new THREE.MeshBasicMaterial({color:'#e8c8a3',transparent:true,opacity:.7,depthTest:false}),guide=new THREE.Mesh(new THREE.TorusGeometry(1,.0022,4,160),guideMat);guide.rotation.x=Math.PI/2;guide.visible=false;guide.renderOrder=4;scene.add(guide);
 function guideAt(y){invalidate();hoverHeight=P.clamp(y,0.04,1);const r=radiusAt(hoverHeight)+.009;guide.scale.set(r,r,1);guide.position.set(0,.51+.045+hoverHeight*H(),0);guide.visible=phase==='shape';}
 function hit(e){const b=canvas.getBoundingClientRect();pointer.set((e.clientX-b.left)/b.width*2-1,-(e.clientY-b.top)/b.height*2+1);raycaster.setFromCamera(pointer,camera);return raycaster.intersectObject(pot)[0];}
 function down(e){if(presentationOnly||animatedPreview)return;if(e.button!==0||drag||e.isPrimary===false)return;pendingHover=null;const found=hit(e);if(phase==='shape'&&!found)return;if(phase==='shape'&&(rpm<.5||callbacks.canSculpt?.()===false)){callbacks.onBlocked?.();return;}e.preventDefault();canvas.focus({preventScroll:true});canvas.setPointerCapture(e.pointerId);document.body.dataset.dragging='true';const local=found?pot.worldToLocal(found.point.clone()):null;drag={id:e.pointerId,x:e.clientX,y:e.clientY,originX:e.clientX,reach:Math.max(60,canvas.getBoundingClientRect().height*.18),pressure:0,target:0,didSculpt:false,center:local?P.clamp((local.y-.045)/H(),.06,1):.5,sign:pointer.x<0?-1:1};if(phase==='shape'){guideAt(drag.center);callbacks.onStrokeStart?.();}}
 function move(e){if(presentationOnly||animatedPreview)return;if(drag&&e.pointerId!==drag.id)return;if(drag){const dx=e.clientX-drag.x,dy=e.clientY-drag.y;drag.x=e.clientX;drag.y=e.clientY;if(phase==='shape'){drag.target=P.touchTarget((e.clientX-drag.originX)*drag.sign,drag.reach);}else{orbit-=dx*.006;tilt=P.clamp(tilt+dy*.004,-.02,.9);setCamera();}}else if(phase==='shape'){pendingHover={clientX:e.clientX,clientY:e.clientY};}}
 // 高频鼠标事件只保留最后一个位置，每个展示帧最多进行一次完整网格拾取。
 function updateHover(){if(!pendingHover||drag||phase!=='shape')return;const point=pendingHover;pendingHover=null;const found=hit(point);if(found){const local=pot.worldToLocal(found.point.clone());guideAt((local.y-.045)/H());}else guide.visible=false;}
 function shapeUnderTouch(dt){if(!drag||phase!=='shape'||rpm<.5)return;const touch=P.stepTouch(drag.pressure,drag.target,dt);drag.pressure=touch.pressure;if(Math.abs(touch.delta)>1e-7&&callbacks.onSculpt?.(drag.center,touch.delta,brushRadius,rpm)){drag.didSculpt=true;const n=Math.round(drag.center*(P.COUNT-1));scratches[n]=Math.min(2,scratches[n]+Math.abs(touch.delta)*1.2);guideAt(drag.center);}guideMat.opacity=.35+Math.abs(drag.pressure)*.5;}
 function up(e){if(!drag||(e&&e.pointerId!==drag.id))return;const previous=drag;drag=null;if(canvas.hasPointerCapture(previous.id))canvas.releasePointerCapture(previous.id);document.body.dataset.dragging='false';guideMat.opacity=.7;if(phase==='shape'&&previous.didSculpt)callbacks.onStrokeEnd?.();}
 canvas.addEventListener('pointerdown',down);canvas.addEventListener('pointermove',move);canvas.addEventListener('pointerup',up);canvas.addEventListener('pointercancel',up);canvas.addEventListener('lostpointercapture',up);canvas.addEventListener('pointerleave',()=>{pendingHover=null;if(!drag)guide.visible=false;});
 const renderSize=new THREE.Vector2();
 function resizeCanvas(){const size=presentationOnly?{width:canvas.clientWidth,height:canvas.clientHeight}:canvas.getBoundingClientRect(),width=size.width,height=size.height;if(!width||!height)return;renderer.getSize(renderSize);const resized=renderSize.x!==width||renderSize.y!==height,aspectChanged=camera.aspect!==width/height;if(resized)renderer.setSize(width,height,false);if(aspectChanged){camera.aspect=width/height;camera.updateProjectionMatrix();}if(resized||aspectChanged)invalidate();}
 const resizer=filmCapture?null:new ResizeObserver(resizeCanvas);resizer?.observe(canvas);
 rebuild();let ready=false;
 function recordFrame(now,dt,rawDt,started,clockMode='raf'){
  const ended=performance.now();
  const state={wheelAngle:(angle%(Math.PI*2)).toFixed(5),motorRpm:rpm.toFixed(3),touchPressure:(drag?.pressure||0).toFixed(4),middleRadius:radiusAt(.5).toFixed(6),frameSerial:String(++renderedFrames),frameClock:clockMode,frameNow:now.toFixed(3),frameDt:dt.toFixed(6),frameRawDt:rawDt.toFixed(6),framePerfStart:started.toFixed(3),framePerfEnd:ended.toFixed(3)};
  for(const key in state)if(canvas.dataset[key]!==state[key])canvas.dataset[key]=state[key];
  if(!ready){ready=true;callbacks.onReady?.();}
 }
 function renderScene(){if(heroLaser)laserPixelRatio.value=renderer.getPixelRatio();renderer.shadowMap.needsUpdate=needsShadow;needsShadow=false;renderer.render(scene,camera);}
 function reportFrame(now,started,dt,rawDt){callbacks.onFrame?.({now,dt,rawDt,frameSerial:renderedFrames,presentationAngle:rotor.rotation.y,motorRpm:rpm,renderMs:performance.now()-started,phase,visible,drawCalls:renderer.info?.render?.calls??0,triangles:renderer.info?.render?.triangles??0});}
 function drawPresentation(now){
  frame=0;if(disposed||!visible)return;drawing=true;
  const started=performance.now(),{dt,rawDt}=consumeFrameTime(now);let animate=false;
  try{
   // 返回 true 可让调用方的镜头缓动继续；停止后不再请求空白帧。
   animate=callbacks.onTick?.(0,dt)===true;
   if(changed){rebuild();needsRender=true;needsShadow=true;}
   if(needsRender){needsRender=false;targetGuide.rotation.y=orbit;renderScene();recordFrame(now,dt,rawDt,started);reportFrame(now,started,dt,rawDt);}
  }finally{drawing=false;if(!disposed&&visible&&(animate||needsRender)&&!frame)frame=requestAnimationFrame(draw);else if(!frame)resetFrameClock();}
 }
 function draw(now){
  if(presentationOnly){drawPresentation(now);return;}frame=0;if(disposed||!visible)return;
  const started=performance.now(),{dt,rawDt}=consumeFrameTime(now);elapsed+=dt;
  if(entranceTime<entranceDuration){entranceTime=Math.min(entranceDuration,entranceTime+dt);cameraDistance=baseCameraDistance*(1+.04*(1-entranceTime/entranceDuration)**3);setCamera();}
  rpm=P.stepMotor(rpm,targetRpm,dt);if(rpm<.015)rpm=0;updateHover();shapeUnderTouch(dt);angle+=rpm/60*Math.PI*2*dt;updatePresentationRotation();targetGuide.rotation.y=orbit;
  // 首页制作在渲染前推进，避免每个阶段晚一帧显示；工作台保留原有回调时序。
  if(animatedPreview)callbacks.onTick?.(rpm,dt);
  if(changed){rebuild();needsShadow=true;}needsRender=false;renderScene();recordFrame(now,dt,rawDt,started);if(!animatedPreview)callbacks.onTick?.(rpm,dt);reportFrame(now,started,dt,rawDt);
  if(!disposed&&visible&&!frame)frame=requestAnimationFrame(draw);
 }
 // 只在工作台构造期预热：在首页动画建立前完成着色器、缓冲和阴影首次绘制。
 // 不读物理时钟、不触发游戏/就绪/验收回调；真正可见的首帧仍按正常 RAF 绘制。
 if(callbacks.prewarm===true&&!presentationOnly&&!animatedPreview){resizeCanvas();renderer.compile(scene,camera);renderScene();}
 sceneReady=true;callbacks.onVisibility?.(visible,performance.now());if(!filmCapture){if(presentationOnly)invalidate(true);else frame=requestAnimationFrame(draw);}
 function setMaterial(){
  invalidate(true);
  const spec=materialFor(glaze,surface,finish);
  ceramic.color.set(ceramic.map?'#ffffff':spec.color);glazeAccent.value.set(spec.accent);surfaceMode.value=spec.mode;
  for(const key of ['roughness','clearcoat','clearcoatRoughness','metalness','bumpScale','envMapIntensity'])ceramic[key]=spec[key];
  pot.material=phase==='shape'?clay:ceramic;
  canvas.dataset.glaze=glaze;canvas.dataset.surface=surface;canvas.dataset.material=phase==='shape'?'clay':'ceramic';
 }
 return {
  filmAssetsReady,
  // 仅本地影片工具启用：不读墙钟、不创建 RAF，保证每张图片对应调用方指定的同一时间。
  renderFilmFrame({dt=1/60,width=1440,height=1440,motorRpm=18,wheelAngle,timeSeconds}={}){
   if(!filmCapture)throw new Error('Film rendering requires the explicit filmCapture option.');
   if(disposed)throw new Error('Film renderer has been disposed.');
   if(!Number.isFinite(dt)||dt<0||dt>.1)throw new RangeError('Film dt must be between 0 and 0.1 seconds.');
   if(!Number.isInteger(width)||!Number.isInteger(height)||width<64||height<64||width>4096||height>4096)throw new RangeError('Film dimensions must be integers from 64 to 4096.');
   if(timeSeconds!==undefined&&(!Number.isFinite(timeSeconds)||timeSeconds<0))throw new RangeError('Film time must be a finite non-negative number.');
   const started=performance.now();
   renderer.getSize(renderSize);if(renderSize.x!==width||renderSize.y!==height)renderer.setSize(width,height,false);
   if(camera.aspect!==width/height){camera.aspect=width/height;camera.updateProjectionMatrix();}
   rpm=Number.isFinite(motorRpm)?P.clamp(motorRpm,0,90):0;targetRpm=rpm;elapsed=timeSeconds??elapsed+dt;
   angle=Number.isFinite(wheelAngle)?wheelAngle:angle+rpm/60*Math.PI*2*dt;
   updatePresentationRotation();guide.visible=false;targetGuide.visible=false;
   if(changed){rebuild();needsShadow=true;}needsRender=false;renderScene();recordFrame(elapsed*1000,dt,dt,started,'film');
   const result={elapsed,dt,rpm,wheelAngle:angle,presentationAngle:rotor.rotation.y,width,height,renderMs:performance.now()-started,drawCalls:renderer.info?.render?.calls??0};
   return Object.freeze(result);
  },
  setProfile(v,type=kind){values=v.slice();kind=type;changed=true;invalidate(true);},setRpm(v){targetRpm=Number.isFinite(v)?P.clamp(v,0,90):0;},get rpm(){return rpm;},get frame(){return frame;},
  setPattern(code, color){
    ceramic.map?.dispose()
    ceramic.map=null
    if(validPattern(code)){
      const map=new THREE.CanvasTexture(glazeCanvas(code,color))
      map.colorSpace=THREE.SRGBColorSpace
      map.wrapS=THREE.RepeatWrapping
      map.anisotropy=Math.min(8,renderer.capabilities.getMaxAnisotropy())
      ceramic.map=map
    }
    canvas.dataset.pattern=String(code||0)
    ceramic.needsUpdate=true
    setMaterial()
  },
  setTarget,setPhase(next){up();pendingHover=null;phase=next;guide.visible=false;targetGuide.visible=targetActive&&phase==='shape';setMaterial();},setGlaze(next){glaze=getGlaze(next).id;setMaterial();},setSurface(next){surface=getSurface(next).id;setMaterial();},setFinish(v){finish=v;setMaterial();},setBrush(v){brushRadius=v;},setGuide(v){guideAt(v);},hideGuide(){guide.visible=false;invalidate();},
  setPresentationView(nextOrbit,nextTilt){const nextYaw=Number.isFinite(nextOrbit)?nextOrbit:orbit,nextPitch=Number.isFinite(nextTilt)?P.clamp(nextTilt,-.02,.9):tilt;if(Math.abs(nextYaw-orbit)<1e-7&&Math.abs(nextPitch-tilt)<1e-7)return;orbit=nextYaw;tilt=nextPitch;setCamera();},
  setPresentationScale(value){if(!Number.isFinite(value))return;const next=P.clamp(value,.85,1.25);if(next===presentationScale)return;presentationScale=next;baseCameraDistance=7.5/next;cameraDistance=baseCameraDistance*(entranceTime<entranceDuration?1+.04*(1-entranceTime/entranceDuration)**3:1);setCamera();},
  // 器物局部原点在底面：只缩放高度即可保持贴盘，不改真实轮廓、几何或游戏高度。
  setPresentationHeight(value){if(!animatedPreview||!Number.isFinite(value))return;const next=P.clamp(value,.65,1.15);if(next===pot.scale.y)return;pot.scale.y=next;canvas.dataset.presentationHeight=next.toFixed(4);invalidate(true);},
  get presentationAngle(){return rotor.rotation.y;},
  setPresentationRotation(value){if(!animatedPreview||(value!==null&&!Number.isFinite(value)))return;if(value===null){if(presentationRotation===null)return;presentationOffset=rotor.rotation.y-angle;presentationRotation=null;}else{if(presentationRotation===value)return;presentationRotation=value;}updatePresentationRotation();invalidate();},
  setGlazeReveal(value){if(!heroReveal||!Number.isFinite(value))return;const next=P.clamp(value,0,1);if(next===glazeReveal.value)return;glazeReveal.value=next;canvas.dataset.glazeReveal=next.toFixed(4);invalidate();},
  setLaserEngraving(progress,active){if(!heroLaser)return;const nextProgress=Number.isFinite(progress)?P.clamp(progress,0,1):laserProgress.value,nextActive=typeof active==='boolean'?(active?1:0):laserActive.value;if(nextProgress===laserProgress.value&&nextActive===laserActive.value)return;laserProgress.value=nextProgress;laserActive.value=nextActive;canvas.dataset.laserProgress=nextProgress.toFixed(4);canvas.dataset.laserActive=String(nextActive===1);invalidate();},
  orbitView(deltaOrbit=0,deltaTilt=0){if(Number.isFinite(deltaOrbit))orbit+=deltaOrbit;if(Number.isFinite(deltaTilt))tilt=P.clamp(tilt+deltaTilt,-.02,.9);setCamera();},
  resetView(){orbit=.28;tilt=.24;setCamera();},setVisible(v){const next=!!v;if(visible===next)return;visible=next;resetFrameClock();callbacks.onVisibility?.(visible,performance.now());if(!visible){up();pendingHover=null;guide.visible=false;cancelAnimationFrame(frame);frame=0;}else if(!filmCapture){if(presentationOnly)invalidate();else if(!frame)frame=requestAnimationFrame(draw);}},
  capture(width=1000,height=1100){
   if(software){width=Math.round(width*.6);height=Math.round(height*.6)}
   const oldSize=renderer.getSize(new THREE.Vector2()),oldRatio=renderer.getPixelRatio(),oldAspect=camera.aspect,oldOrbit=orbit,oldTilt=tilt,oldGuide=guide.visible,oldRotor=rotor.rotation.y,oldDistance=cameraDistance,oldLaserProgress=laserProgress.value,oldLaserActive=laserActive.value;
   // 导出只调整展示朝向，不写入物理 angle；无论截图成败都恢复正在运行的转盘。
   try{guide.visible=false;orbit=.28;tilt=.24;rotor.rotation.y=0;laserProgress.value=1;laserActive.value=0;cameraDistance=7.5;setCamera();renderer.setPixelRatio(1);renderer.setSize(width,height,false);camera.aspect=width/height;camera.updateProjectionMatrix();if(changed){rebuild();needsShadow=true;}renderScene();return canvas.toDataURL('image/png');}
   finally{camera.aspect=oldAspect;camera.updateProjectionMatrix();orbit=oldOrbit;tilt=oldTilt;rotor.rotation.y=oldRotor;laserProgress.value=oldLaserProgress;laserActive.value=oldLaserActive;cameraDistance=oldDistance;setCamera();guide.visible=oldGuide;renderer.setPixelRatio(oldRatio);renderer.setSize(oldSize.x,oldSize.y,false);renderScene();}
  },
  dispose(){disposed=true;document.removeEventListener?.('visibilitychange',resetFrameClock);cancelAnimationFrame(frame);resizer?.disconnect();renderer.dispose();env.dispose();scene.traverse(o=>{if(o.geometry)o.geometry.dispose();if(o.material){const mats=Array.isArray(o.material)?o.material:[o.material];mats.forEach(m=>m.dispose());}});ceramic.map?.dispose();bump.dispose();plateTex.dispose();dialTexture.dispose();brandSeal?.dispose();},
 };
}

/* 四首原创程序音景；跑轮只改变轻敲与转盘声，不伪装为音乐节拍来源。 */
const TRACKS = Object.freeze([
  {id:'wood-light',bpm:58,beats:48,title:['木与光','Wood & Light'],mood:['柔钢琴 · 木质泛音','Soft piano · wooden overtones']},
  {id:'rain-window',bpm:52,beats:32,title:['雨窗','Rain at the Window'],mood:['细雨 · 稀疏琴音','Soft rain · scattered keys']},
  {id:'seed-song',bpm:64,beats:48,title:['籽间','Between the Seeds'],mood:['暖木拨弦 · 慢拍','Warm plucked strings · easy rhythm']},
  {id:'moon-nest',bpm:42,beats:32,title:['月下小窝','Moonlit Nest'],mood:['低音弦垫 · 夜间留白','Low pads · room for quiet']}
].map(track=>Object.freeze({...track,title:Object.freeze(track.title),mood:Object.freeze(track.mood)})));
const SCORE = TRACKS[0];
const scoreFor = id => TRACKS.find(track=>track.id===id);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const hz = note => 440 * 2 ** ((note - 69) / 12);

// 同一套 PCM 同时用于页面播放和离线试听，避免验收音频与实际成品不一致。
function renderMusic(sampleRate = 32000, trackId = SCORE.id) {
  const score=scoreFor(trackId);if(!score)throw new RangeError('Unknown soundscape');
  const beat = 60 / score.bpm, length = Math.round(score.beats * beat * sampleRate);
  const dry = [new Float32Array(length), new Float32Array(length)];
  function note(midi, startBeat, seconds, gain, pan, pad = false, voice = 'piano') {
    const frequency = hz(midi), start = Math.round(startBeat * beat * sampleRate);
    const count = Math.round(seconds * sampleRate);
    const left = Math.cos((pan + 1) * Math.PI / 4), right = Math.sin((pan + 1) * Math.PI / 4);
    for (let i = 0; i < count; i++) {
      const t = i / sampleRate, end = Math.min(1, (seconds - t) / (pad ? 2.4 : .25));
      const attack = 1 - Math.exp(-t / (pad ? 1.6 : voice==='pluck' ? .012 : .036));
      const decay = Math.exp(-t / (pad ? 10 : voice==='pluck' ? .9 : 2.0));
      const phase = 2 * Math.PI * frequency * t;
      const tone = pad
        ? Math.sin(phase) + .25 * Math.sin(phase * 1.0011) + .065 * Math.sin(phase * 2)
        : voice==='pluck' ? Math.sin(phase)+.32*Math.exp(-t*1.6)*Math.sin(phase*2)+.12*Math.exp(-t*3.2)*Math.sin(phase*3)+.035*Math.exp(-t*6)*Math.sin(phase*5)
        : Math.sin(phase) + .14 * Math.exp(-t * 1.3) * Math.sin(phase * 2.002) + .032 * Math.exp(-t * 2.4) * Math.sin(phase * 3.006);
      const value = tone * attack * decay * end * end * gain;
      const at = (start + i) % length;
      dry[0][at] += value * left; dry[1][at] += value * right;
    }
  }
  if(trackId==='wood-light'){
  // 每句十二拍，旋律留出呼吸，不用鼓组、尖亮铃音或强拍催促手势。
  const chords = [[53, 57, 60, 64], [48, 55, 59, 64], [50, 57, 60, 65], [48, 55, 60, 62]];
  const phrases = [
    [[1,65],[5,64],[9.5,60]],
    [[2,64],[7,62],[10.5,59]],
    [[1,65],[5.5,64],[9,60]],
    [[2,62],[6.5,60],[10.5,55]]
  ];
  chords.forEach((chord, bar) => {
    chord.forEach((midi, i) => note(midi, bar * 12 + i * .045, 14.4, .029, (i - 1.5) * .24, true));
    phrases[bar].forEach(([time, midi], i) => note(midi, bar * 12 + time, 6.8, i ? .13 : .15, Math.sin(bar * 2 + i) * .28));
    note(chord[0] - 12, bar * 12 + .35, 9, .055, 0, true);
  });
  }else if(trackId==='rain-window'){
    // 雨声先做双层低通再取差，去掉白噪的刺耳高频；环形预热保持循环点连续。
    const noise=new Float32Array(length);let seed=73129;
    for(let i=0;i<length;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;noise[i]=seed/2147483648-1;}
    for(let ch=0;ch<2;ch++){
      let fast=0,slow=0;const shift=ch*Math.round(sampleRate*.137);
      for(let i=-8192;i<length;i++){
        const value=noise[((i+shift)%length+length)%length];fast+=.055*(value-fast);slow+=.006*(value-slow);
        if(i>=0){const drift=.76+.18*Math.sin(i/length*Math.PI*4+ch*.6);dry[ch][i]+=(fast-slow)*drift*.3;}
      }
    }
    const rainChords=[[50,57,62],[48,55,60],[46,53,60],[48,55,62]];
    rainChords.forEach((chord,bar)=>{
      chord.forEach((midi,i)=>note(midi,bar*8+i*.12,11,.021,(i-1)*.4,true));
      note([62,60,65,57][bar],bar*8+2.8,5.2,.073,bar%2?.35:-.35);
    });
  }else if(trackId==='seed-song'){
    // 独立的六拍拨弦句：短木质起音、错开的低弦，不复用钢琴旋律。
    const roots=[48,53,55,50,48,53,55,48],patterns=[[0,7,12,16,12],[0,9,12,16,7],[0,7,14,19,14],[0,7,12,15,7]];
    roots.forEach((root,bar)=>{
      const pattern=patterns[bar%4];
      [0,.9,2.25,3.6,4.8].forEach((at,i)=>note(root+pattern[i],bar*6+at,3.2,i===0?.12:.085,Math.sin(bar+i)*.32,false,'pluck'));
      note(root-12,bar*6+.1,7,.045,0,true);
      if(bar%2===0)note(root+7,bar*6+3.1,8,.017,.2,true);
    });
  }else{
    // 夜间音景靠四个长和声呼吸，几乎不含重复节奏；低声部有独立旋律线。
    [[41,48,53,60],[43,50,57,62],[38,45,53,60],[41,48,55,60]].forEach((chord,bar)=>{
      chord.forEach((midi,i)=>note(midi,bar*8+i*.23,17,.038,(i-1.5)*.36,true));
      if(bar===0||bar===2)note(chord[3]+5,bar*8+5.5,7.5,.045,bar===0?-.4:.4);
    });
  }
  const channels = dry.map(channel => channel.slice());
  // 环形尾音让四句自然衔接；不使用有接缝的文件拼接。
  for (const [delay, level] of [[.27,.11],[.49,.085],[.83,.06],[1.31,.035],[1.89,.018]]) {
    const offset = Math.round(delay * sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      let low = 0;
      // 先用循环末尾预热滤波器，首尾延迟状态一致，避免循环点轻响。
      for(let i=length-128;i<length;i++)low += .17 * (dry[1-ch][(i-offset+length)%length]-low);
      for (let i = 0; i < length; i++) {
        low += .17 * (dry[1-ch][(i - offset + length) % length] - low);
        channels[ch][i] += low * level;
      }
    }
  }
  let peak = 0,energy=0;
  for (const channel of channels) for (const value of channel){peak=Math.max(peak,Math.abs(value));energy+=value*value;}
  const rms=Math.sqrt(energy/(length*2));
  const scale = peak > 0 ? Math.min(.42/peak,.105/Math.max(rms,1e-9)) : 1;
  for (const channel of channels) for (let i=0;i<length;i++) channel[i] *= scale;
  return { sampleRate, channels, duration: length / sampleRate, trackId:score.id };
}

function renderTap(sampleRate = 32000) {
  const data = new Float32Array(Math.round(sampleRate * .22));
  for (let i=0;i<data.length;i++) {
    const t=i/sampleRate, envelope=(1-Math.exp(-t/.0025))*Math.exp(-t*37)*(1-t/.22);
    data[i]=envelope*(Math.sin(t*2*Math.PI*190)+.32*Math.sin(t*2*Math.PI*487)+.08*Math.sin(t*2*Math.PI*936))*.55;
  }
  return data;
}

function createSoundscape({onChange=()=>{},WorkerCtor=globalThis.Worker}={}) {
  let context, master, music, musicGain, wheel, wheelGain, analyser, meterData, timer, suspendTimer, nextBeat=0, beatIndex=0;
  let on=false, starting=false, volume=.36, wheelEnabled=true, activity=0, error=false, intent=0, disposed=false;
  let startPromise=null, cancelResume=null, trackId=SCORE.id, preparingTrackId=null, trackIntent=0;
  let synthWorker=null, workerUrl=null, workerDisabled=false, renderSerial=0;
  const renderedTracks=new Map(),renderingTracks=new Map(),renderRequests=new Map();
  // Worker 内嵌以保持单文件交付；仅传输本项目自己生成的 PCM，不访问网络。
  function finishWorker(){
    synthWorker?.terminate();synthWorker=null;
    if(workerUrl){URL.revokeObjectURL(workerUrl);workerUrl=null;}
    for(const request of renderRequests.values()){clearTimeout(request.timeout);request.reject(Error('Audio worker unavailable'));}
    renderRequests.clear();
  }
  function worker(){
    if(synthWorker)return synthWorker;
    if(workerDisabled||typeof WorkerCtor!=='function')return null;
    try{
      const source=`const TRACKS=${JSON.stringify(TRACKS)};const SCORE=TRACKS[0];const scoreFor=${scoreFor.toString()};const hz=${hz.toString()};${renderMusic.toString()};onmessage=({data})=>{try{const audio=renderMusic(data.sampleRate,data.trackId);postMessage({id:data.id,audio},audio.channels.map(channel=>channel.buffer));}catch(error){postMessage({id:data.id,error:String(error)});}};`;
      workerUrl=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
      synthWorker=new WorkerCtor(workerUrl);
      synthWorker.onmessage=({data})=>{
        const request=renderRequests.get(data.id);if(!request)return;
        renderRequests.delete(data.id);clearTimeout(request.timeout);
        if(data.error)request.reject(Error(data.error));else request.resolve(data.audio);
      };
      synthWorker.onerror=()=>{workerDisabled=true;finishWorker();};
      return synthWorker;
    }catch{workerDisabled=true;finishWorker();return null;}
  }
  async function prepareTrack(value){
    if(disposed||!scoreFor(value))return false;
    if(renderedTracks.has(value))return true;
    if(renderingTracks.has(value))return renderingTracks.get(value);
    const promise=(async()=>{
      let data;
      try{
        const target=worker();if(!target)throw Error('Audio worker unavailable');
        data=await new Promise((resolve,reject)=>{
          const id=++renderSerial;
          const timeout=setTimeout(()=>{workerDisabled=true;finishWorker();},15000);
          renderRequests.set(id,{resolve,reject,timeout});
          try{target.postMessage({id,trackId:value,sampleRate:32000});}catch(error){clearTimeout(timeout);renderRequests.delete(id);reject(error);}
        });
      }catch{
        if(disposed)return false;
        // 旧浏览器保留可用性；先让出主线程，再执行有界的离线合成。
        await new Promise(resolve=>setTimeout(resolve,0));if(disposed)return false;
        data=renderMusic(32000,value);
      }
      if(disposed)return false;renderedTracks.set(value,data);return true;
    })();
    renderingTracks.set(value,promise);
    try{return await promise;}finally{if(renderingTracks.get(value)===promise)renderingTracks.delete(value);}
  }
  const retiringMusic=new Set();
  const cachedBuffers = new Map();
  const playing=()=>on&&context?.state==='running'&&!disposed;
  function changed(){onChange({on:playing(),starting,volume,wheelEnabled,error,contextState:context?.state||'uninitialized',trackId,preparingTrackId});}
  function buffer(data) {
    const result=context.createBuffer(data.channels.length,data.channels[0].length,data.sampleRate);
    data.channels.forEach((channel,i)=>result.copyToChannel(channel,i)); return result;
  }
  function initialize(){
    if(context&&context.state!=='closed')return;
    const Audio=window.AudioContext||window.webkitAudioContext;
    if(!Audio)throw Error('Audio unavailable');
    context=new Audio();music=null;musicGain=null;wheel=null;wheelGain=null;cachedBuffers.clear();retiringMusic.clear();
    master=context.createGain();master.gain.value=0;analyser=context.createAnalyser();analyser.fftSize=1024;meterData=new Float32Array(1024);master.connect(analyser);analyser.connect(context.destination);
    const ownedContext=context;
    context.addEventListener('statechange',()=>{
      if(disposed||context!==ownedContext)return;
      if(context.state!=='running'){clearInterval(timer);timer=null;}
      else if(on){beginSchedule();updateLevels();}
      changed();
    });
  }
  function replaceMusic(crossfade=false){
    const old=music,oldGain=musicGain;
    const key='music:'+trackId;
    if(!cachedBuffers.has(key)){
      let data=renderedTracks.get(trackId);
      if(!data){data=renderMusic(32000,trackId);renderedTracks.set(trackId,data);}
      cachedBuffers.set(key,buffer(data));
    }
    const now=context.currentTime;
    const next=context.createBufferSource(),nextGain=context.createGain();
    next.buffer=cachedBuffers.get(key);next.loop=true;nextGain.gain.value=crossfade?0:1;
    next.connect(nextGain);nextGain.connect(master);next.start();music=next;musicGain=nextGain;
    if(crossfade)nextGain.gain.setTargetAtTime(1,now,.22);
    if(old){
      const retiring={source:old,gain:oldGain};retiringMusic.add(retiring);
      old.onended=()=>{old.disconnect();oldGain.disconnect();retiringMusic.delete(retiring);};
      oldGain.gain.setTargetAtTime(0,now,crossfade?.18:.01);old.stop(now+(crossfade?.9:.03));
    }
  }
  function build(){
    if(music)return;
    replaceMusic();
    const rate=32000,data=new Float32Array(rate*2);
    for(let i=0;i<data.length;i++){const t=i/rate;data[i]=(.7*Math.sin(t*2*Math.PI*38)+.12*Math.sin(t*2*Math.PI*76))*.12;}
    wheel=context.createBufferSource();wheel.buffer=buffer({sampleRate:rate,channels:[data]});wheel.loop=true;
    wheelGain=context.createGain();wheelGain.gain.value=0;wheel.connect(wheelGain);wheelGain.connect(master);wheel.start();
    cachedBuffers.set('tap',buffer({sampleRate:32000,channels:[renderTap()]}));
  }
  function updateLevels(){
    if(!master||context.state==='closed')return;
    const now=context.currentTime;
    master.gain.setTargetAtTime(playing()?volume*.62:0,now,playing()&&volume>0?.65:.055);
    wheelGain?.gain.setTargetAtTime(playing()&&wheelEnabled?Math.min(.12,activity*.004):0,now,.45);
    wheel?.playbackRate.setTargetAtTime(.8+Math.min(activity,70)*.012,now,.4);
  }
  function schedule(){
    if(!playing())return;
    const now=context.currentTime, beat=60/scoreFor(trackId).bpm;
    if(nextBeat<now-.5)nextBeat=now+.04;
    while(nextBeat<now+.14){
      if(wheelEnabled&&activity>.5&&beatIndex%(activity>=23?2:4)===0){
        const tap=context.createBufferSource(),gain=context.createGain();tap.buffer=cachedBuffers.get('tap');
        gain.gain.value=activity>=23?.045:.028;tap.connect(gain);gain.connect(master);
        tap.onended=()=>{tap.disconnect();gain.disconnect();};tap.start(nextBeat);
      }
      nextBeat+=beat;beatIndex++;
    }
  }
  function beginSchedule(){clearInterval(timer);timer=setInterval(schedule,50);schedule();}
  function resume(request){
    // 有些浏览器会让未获用户手势的 resume 永远 pending；允许明确取消或重新尝试。
    return new Promise((resolve,reject)=>{
      let settled=false;
      const finish=(fn,value)=>{if(settled)return;settled=true;clearTimeout(timeout);if(cancelResume===cancel)cancelResume=null;fn(value);};
      const cancel=()=>finish(resolve,false);
      const timeout=setTimeout(()=>finish(reject,Error('Audio permission not granted')),2500);
      cancelResume=cancel;
      try{Promise.resolve(context.resume()).then(()=>finish(resolve,request===intent),error=>finish(reject,error));}
      catch(error){finish(reject,error);}
    });
  }
  function start(){
    if(disposed)return Promise.reject(Error('Audio has been disposed'));
    if(playing())return Promise.resolve(true);
    if(starting)return startPromise;
    const request=++intent;starting=true;on=false;error=false;clearTimeout(suspendTimer);changed();
    startPromise=(async()=>{
      try{
        initialize();if(!await resume(request)||request!==intent)return false;
        if(context.state!=='running')throw Error('Audio not running');
        // 准备期间允许选曲；只用最新选择启动，暂停/销毁不会被晚到结果唤醒。
        let readyTrack;
        do{readyTrack=trackId;if(!await prepareTrack(readyTrack)||request!==intent)return false;}while(readyTrack!==trackId);
        if(context.state!=='running')throw Error('Audio not running');
        build();on=true;nextBeat=context.currentTime+.1;updateLevels();beginSchedule();return true;
      }catch(e){if(request!==intent)return false;on=false;error=true;updateLevels();throw e;}
      finally{if(request===intent){starting=false;startPromise=null;changed();}}
    })();
    return startPromise;
  }
  return {
    get contextState(){return context?.state||'uninitialized';},get level(){if(!analyser||context.state!=='running')return 0;analyser.getFloatTimeDomainData(meterData);let sum=0;for(const value of meterData)sum+=value*value;return Math.sqrt(sum/meterData.length);},
    get on(){return playing();},get starting(){return starting;},get volume(){return volume;},get wheelEnabled(){return wheelEnabled;},get trackId(){return trackId;},get preparingTrackId(){return preparingTrackId;},
    start,
    stop(){
      intent++;on=false;starting=false;cancelResume?.();startPromise=null;clearInterval(timer);timer=null;updateLevels();clearTimeout(suspendTimer);
      if(context&&context.state!=='closed')suspendTimer=setTimeout(()=>{if(!on&&!starting)context.suspend().catch(()=>{});},400);
      changed();
    },
    prepareTrack,
    async setTrackAsync(value){
      if(disposed||!scoreFor(value))return false;
      const request=++trackIntent;
      // 未建立声源时只保存选择，仍由用户播放动作启动音频。
      if(!music||context?.state==='closed')return this.setTrack(value);
      preparingTrackId=value;changed();
      try{
        if(!await prepareTrack(value)||request!==trackIntent||disposed)return false;
        return this.setTrack(value);
      }catch{
        if(request===trackIntent&&!disposed){error=true;changed();}return false;
      }finally{
        if(request===trackIntent){preparingTrackId=null;changed();}
      }
    },
    setTrack(value){
      if(disposed||!scoreFor(value))return false;
      trackIntent++;preparingTrackId=null;
      if(value===trackId){changed();return true;}
      const previous=trackId;trackId=value;
      try{if(music&&context?.state!=='closed'){replaceMusic(playing());nextBeat=context.currentTime+.1;beatIndex=0;}}
      catch(e){trackId=previous;error=true;changed();return false;}
      error=false;changed();return true;
    },
    setVolume(value){volume=clamp(Number(value)||0,0,1);updateLevels();changed();},
    setWheelEnabled(value){wheelEnabled=!!value;updateLevels();changed();},
    update(rpm){const next=clamp(Number(rpm)||0,0,120);if(Math.abs(next-activity)<.1&&next!==0)return;activity=next;updateLevels();},
    dispose(){intent++;trackIntent++;preparingTrackId=null;finishWorker();renderedTracks.clear();on=false;starting=false;disposed=true;cancelResume?.();startPromise=null;clearInterval(timer);timer=null;clearTimeout(suspendTimer);for(const item of retiringMusic){try{item.source.stop();}catch{}item.source.disconnect();item.gain.disconnect();}retiringMusic.clear();try{music?.stop();wheel?.stop();}catch{}context?.close().catch(()=>{});}
  };
}











/* 器形题库和本地挑战 */
function createOrders(hooks){
 const P=window.Pottery,$=id=>document.getElementById(id);
 const put=(id,value)=>{if($(id).textContent!==String(value))$(id).textContent=value;};
 const catalog=[
  ['cup','easy'],['beaker','easy'],['flare','easy'],
  ['vase','medium'],['jar','medium'],['pear','medium'],
  ['spindle','advanced'],['gourd','advanced'],['tulip','advanced']
 ];
 const words={
  notReady:['转盘尚未就绪，请返回工作台查看。','The wheel is not ready. Return to Studio to check.'],
  open:['去挑战工坊 ↗','Explore commissions ↗'],chapter:['挑战工坊 · 九种器形','THE COMMISSION SHELF · NINE FORMS'],choose:['今天，做一件什么？','What will you make today?'],
  rules:['选一件器形，找一种节奏。','Choose a form. Find your rhythm.'],
  cup:['弧线杯','Curved cup'],beaker:['折线杯','Angled beaker'],flare:['喇叭瓶','Flared vase'],vase:['束口瓶','Narrow-neck vase'],jar:['圆腹罐','Round jar'],pear:['梨形瓶','Pear vase'],spindle:['纺锤瓶','Spindle vase'],gourd:['葫芦瓶','Double gourd'],tulip:['花口瓶','Tulip vase'],
  cupTip:['轻收杯壁，留住微张的口沿。','Taper the wall; leave a gently open rim.'],beakerTip:['上段外放，下段保持直线。','Open the upper wall; keep the lower part straight.'],flareTip:['先收腰，再慢慢打开瓶口。','Narrow the waist, then open the mouth.'],vaseTip:['圆腹、细颈、小翻口。','Round belly, slender neck, a small lip.'],jarTip:['先做饱满的腹部，再收口。','Build a full belly, then narrow the rim.'],pearTip:['重心下移，肩部缓缓收拢。','Keep the fullness low and taper the shoulder.'],spindleTip:['最宽处在中段，两端收细。','Keep the widest point in the middle.'],gourdTip:['上下两个圆腹，中间收腰。','Shape two bellies with a narrow waist.'],tulipTip:['细颈与花口，试试小指腹。','Use a fine touch for the neck and flower-like rim.'],
  easy:['入门','FIRST STEPS'],medium:['进阶','CURVES'],advanced:['精修','FINE WORK'],
  playLabel:['选择玩法','Choose a mode'],study:['临摹练习','Open practice'],turns:['20 圈订单','Twenty turns'],burst:['一跑定形','One run only'],repair:['修坯委托','Rescue a pot'],
  studyShort:['不限圈，慢慢找到手感。','No turn limit. Take your time.'],turnsShort:['用有限的转动，接近目标。','A small budget. Make every turn count.'],burstShort:['它一停稳，这件就定形。','When it stops, your shape is set.'],repairShort:['修好一处，护住其余。限 12 圈。','Fix the flaw. Protect the rest. 12 turns.'],
  studyRule:['没有圈数上限。跑轮停了就休息，满意时交付。','No turn limit. Rest when the wheel rests; deliver when you are ready.'],
  turnsRule:['20 圈陶轮转动用完自动定形。仓鼠跑得越快，可操作的时间越短；停稳后暂停消耗。','The shape sets after 20 pottery-wheel turns. A faster hamster leaves less time; a resting wheel spends no turns.'],
  burstRule:['跑轮停稳后自动定形，也可提前交付。','Finish early or let the wheel come to rest.'],
  repairRule:['从受损陶坯开始，用 12 圈陶轮转动修复一处。轮廓达 85%、完好区保留 90% 视为修复成功；可提前交付，停稳暂停。','Repair a damaged pot in 12 pottery-wheel turns. Success needs 85% shape match and 90% intact area kept. You may deliver early; rest pauses the wheel.'],
  replaceKicker:['开始新挑战','A new commission'],replaceTitle:['先安放这一件。','Keep this moment.'],replaceBody:['工作台上还有未收藏的作品。开始新挑战会替换它。','There is an uncollected piece on your wheel. Starting a new commission replaces it.'],continuePiece:['继续当前作品','Continue this piece'],replacePiece:['放弃并开始','Discard & start'],finishFirst:['先完成当前挑战','Finish my current challenge first'],close:['关闭','Close'],
  start:['开始这件 ↗','Start this piece ↗'],unsaved:['新一局会替换当前陶坯。','A new round replaces the piece on your wheel.'],keepFirst:['先收藏当前作品','Keep my current piece first'],
  remaining:['剩余陶轮圈','Pottery turns left'],spent:['已用陶轮圈','Pottery turns used'],unit:['圈','turns'],match:['轮廓吻合','Shape match'],exit:['返回自由创作','Back to free creation'],
  running:['按住轻推，朝金色轮廓慢慢成形。','Hold a gentle pull toward the gold outline.'],sprinting:['转盘正在加速，试着减轻施力。','The wheel is speeding up. Use a lighter touch.'],waiting:['等仓鼠开工。停稳期间不消耗圈数。','Waiting for the hamster. No turns spent at rest.'],
  coasting:['跑轮停了，陶轮正慢慢停稳。','The wheel stopped. The clay is coasting.'],unknown:['信号未知，本局暂停计数与塑形。','Signal unknown. Shaping and the turn count are paused.'],finished:['器形已定，挑选釉色后收藏。','Shape set. Choose a glaze, then keep it.'],
  studyTitle:['随它转。\n慢慢做。','Follow the wheel.\nTake your time.'],turnsTitle:['20 圈。\n一件订单。','Twenty turns.\nOne commission.'],burstTitle:['这一跑。\n就这一件。','One run.\nOne chance.'],repairTitle:['修好一处。\n守住其余。','Rescue a pot.\nKeep its character.'],
  burstRun:['这一跑结束前，你也可以提前交付。','You can deliver before this run ends.'],burstWait:['等第一次跑动；开局静止不会结算。','Waiting for the first run. Rest at the start does not end it.'],burstCoast:['这一跑停下了，陶轮停稳就定形。','This run has stopped. The shape sets when the clay comes to rest.'],
  repairWall:['杯壁','wall'],repairRim:['口沿','rim'],repairBelly:['腹部','belly'],repairWaist:['束腰','waist'],repairNeck:['瓶颈','neck'],
  repairProgress:['损伤修复','Flaw repaired'],repairPreserved:['完好区保留','Intact area kept'],repairReady:['可交付','Ready to deliver'],repairProtect:['轻一点，保护完好部位','Ease off. Protect the intact area'],repairGoal:['修复：','Rescue: '],repairSuccess:['修复成功。','Pot rescued.'],repairRetry:['再修一次。','Try another rescue.'],repairExhausted:['12 圈已经用完。','All 12 turns are spent.'],repairThreshold:['达标线：轮廓 85% · 完好区 90%。','Goal: 85% shape match · 90% intact area kept.'],
  goal:['目标：','Target: '],submit:['交付器形 ↗','Set this shape ↗'],practice:['模拟练习','SIMULATED PRACTICE'],
  practiceNote:['当前使用模拟跑轮；切换“停跑”可练习应对。','Using simulated activity. Try Rest to practise a stop.'],
  pausedHint:['信号未知 · 本局已暂停','Signal unknown · round paused'],waitingHint:['转盘停稳 · 等仓鼠开工','Wheel at rest · waiting for the hamster'],
  used:['消耗动力','Turns used'],stops:['中途停跑','Stops along the way'],order:['目标器形','Commission'],decorate:['去施釉 ↗','Choose a glaze ↗'],again:['换一份题目','Choose another'],scoring:['成绩随作品保存在本机。','Results stay with your piece on this device.'],
  doneTitle:['这件，定形了。','Your shape is set.'],emptyTitle:['本局还没有加工','No shaping this round.'],exhausted:['20 圈已经用完。接下来，为它挑一层釉。','All 20 turns are spent. Choose a glaze for your piece.'],delivered:['你选择了在这里定形。接下来可以施釉。','You chose to set this shape. It is ready for glaze.'],settled:['仓鼠这一跑结束了。它留下的最后一点动力，决定了这件器形。','This run has ended. The last of its momentum set the shape of this piece.'],empty:['没有加工笔触，本局不计完成度。','No shaping strokes were made, so this round has no match score.']
 };
 const t=key=>words[key]?.[hooks.lang()==='zh'?0:1]||key;
 let selected='cup',play='turns',state=null,lastLang='';
 // 新挑战只有在明确选择后才替换未收藏作品；取消与 Esc 均保留原作。
 const replaceDialog=document.createElement('dialog');replaceDialog.id='challenge-replace-dialog';replaceDialog.className='confirm-dialog';replaceDialog.setAttribute('aria-labelledby','challenge-replace-title');replaceDialog.setAttribute('aria-describedby','challenge-replace-body');
 const replaceTop=document.createElement('div');replaceTop.className='dialog-top';
 const replaceKicker=document.createElement('span'),replaceClose=document.createElement('button');replaceClose.type='button';replaceClose.className='close-button';replaceClose.textContent='×';
 const replaceTitle=document.createElement('h2');replaceTitle.id='challenge-replace-title';
 const replaceBody=document.createElement('p');replaceBody.id='challenge-replace-body';
 const replaceActions=document.createElement('div');replaceActions.className='confirm-actions';
 const continuePiece=document.createElement('button');continuePiece.type='button';continuePiece.className='primary-button';continuePiece.id='challenge-continue';continuePiece.autofocus=true;
 const discardPiece=document.createElement('button');discardPiece.type='button';discardPiece.className='secondary-button';discardPiece.id='challenge-discard';
 const keepPiece=document.createElement('button');keepPiece.type='button';keepPiece.className='text-button';keepPiece.id='challenge-keep-first';
 replaceTop.append(replaceKicker,replaceClose);replaceActions.append(continuePiece,discardPiece);replaceDialog.append(replaceTop,replaceTitle,replaceBody,replaceActions,keepPiece);document.body.append(replaceDialog);
 replaceClose.addEventListener('click',()=>replaceDialog.close());
 continuePiece.addEventListener('click',()=>{replaceDialog.close();hooks.navigate('studio');$('scene').focus({preventScroll:true});});
 discardPiece.addEventListener('click',()=>{replaceDialog.close();startSelected();});
 keepPiece.addEventListener('click',()=>{replaceDialog.close();keepCurrent();});
 function repairCue(commission){const region=t('repair'+commission.region[0].toUpperCase()+commission.region.slice(1));return hooks.lang()==='zh'?region+(commission.direction==='narrow'?'鼓起，向内轻收。':'内陷，向外轻放。'):(commission.direction==='narrow'?'Bulging ':'Pinched ')+region+(commission.direction==='narrow'?'. Press gently inward.':'. Pull gently outward.');}
 function repairSummary(metrics){return `${t('repairProgress')} ${metrics.repair}% · ${t('repairPreserved')} ${metrics.preservation}%`;}

 const optionRoot=document.querySelector('.order-options');optionRoot.replaceChildren();
 for(const [id,level] of catalog){
  const button=document.createElement('button');button.dataset.order=id;button.type='button';
  const number=document.createElement('span');number.className='order-number';number.textContent=String(catalog.findIndex(row=>row[0]===id)+1).padStart(2,'0');
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 100 130');svg.setAttribute('aria-hidden','true');
  const path=document.createElementNS('http://www.w3.org/2000/svg','path'),points=P.orderProfile(id).map((r,i)=>[r*30,115-i/(P.COUNT-1)*100]);
  path.setAttribute('d','M'+points.map(([r,y])=>`${50-r},${y}`).join('L')+'L'+points.slice().reverse().map(([r,y])=>`${50+r},${y}`).join('L')+'Z');svg.append(path);
  const text=document.createElement('span');text.className='order-card-copy';const title=document.createElement('strong'),small=document.createElement('small');title.dataset.orderI18n=id;small.dataset.orderI18n=level;text.append(title,small);
  button.append(number,svg,text);button.addEventListener('click',()=>{selected=id;render();});optionRoot.append(button);
 }
 function open(){if($('order-result').open)$('order-result').close();render();hooks.navigate('orders');}
 function begin(){
  if(!hooks.ready())return;
  if(hooks.dirty()){render();if(!replaceDialog.open)replaceDialog.showModal();return;}
  startSelected();
 }
 function startSelected(){
  if(!hooks.ready())return;
  if($('order-result').open)$('order-result').close();
  const repair=play==='repair'?P.repairCommission(selected):null;
  state={id:selected,play,target:repair?repair.target:P.orderProfile(selected),repair,used:0,edited:false,stops:0,lastSignal:null,armed:false,idleSeconds:0,hadSim:true,status:'running',startedAt:Date.now(),result:null};
  hooks.begin(state.target,repair?.initial,repair);hooks.navigate('studio');render();$('scene').focus({preventScroll:true});
 }
 function finish(reason='delivered'){
  if(!state||state.status!=='running')return;state.status='finished';
  state.result={id:state.id,play:state.play,score:state.edited?P.similarity(hooks.profile(),state.target):0,used:state.used,stops:state.stops,hadSim:state.hadSim,reason,edited:state.edited,startedAt:state.startedAt,endedAt:Date.now()};
  if(state.repair){const metrics=P.repairMetrics(hooks.profile(),state.repair,state.edited);Object.assign(state.result,{repairProgress:metrics.repair,preservation:metrics.preservation,success:metrics.success});}
  hooks.finish();render();$('order-result').showModal();
 }
 function tick(rpm,dt){
  if(!state||state.status!=='running')return;
  state=P.advanceRound(state,rpm,dt,hooks.signal().state);
  if(state.reason)finish(state.reason);
 }
 function keepCurrent(){hooks.navigate('studio');if(state?.status==='running')finish();else hooks.save();}
 function render(){
  replaceKicker.textContent=t('replaceKicker');replaceTitle.textContent=t('replaceTitle');replaceBody.textContent=t('replaceBody');replaceClose.setAttribute('aria-label',t('close'));continuePiece.textContent=t('continuePiece');discardPiece.textContent=t('replacePiece');keepPiece.textContent=t(state?.status==='running'?'finishFirst':'keepFirst');discardPiece.disabled=!hooks.ready();
  if(lastLang!==hooks.lang()){lastLang=hooks.lang();document.querySelectorAll('[data-order-i18n]').forEach(e=>e.textContent=t(e.dataset.orderI18n));}
  document.querySelectorAll('[data-order]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.order===selected)));
  document.querySelectorAll('[data-play]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.play===play)));
  put('order-rules',t(play+'Rule'));put('selected-order-name',t(selected));put('selected-order-tip',play==='repair'?repairCue(P.repairCommission(selected)):t(selected+'Tip'));
  document.body.dataset.challenge=state?state.status:'free';$('open-order').disabled=!hooks.ready();$('start-order').disabled=!hooks.ready();$('order-hud').hidden=!state;document.querySelector('.intro-actions').hidden=!!state;$('new').hidden=!!state;
  $('order-unsaved').hidden=!hooks.dirty();$('order-keep-first').hidden=!hooks.dirty();put('order-keep-first',t(state?.status==='running'?'finishFirst':'keepFirst'));put('order-start-source',t(!hooks.ready()?'notReady':'practiceNote'));
  const heading=state?t(state.play+'Title'):hooks.headline(),lead=state?t(state.play==='repair'?'repairGoal':'goal')+t(state.id):hooks.lead();
  if(document.querySelector('.intro h1').textContent!==heading)document.querySelector('.intro h1').textContent=heading;
  if(document.querySelector('.intro .lead').textContent!==lead)document.querySelector('.intro .lead').textContent=lead;
  if($('repair-metrics'))$('repair-metrics').hidden=!state?.repair;
  if(!state)return;
  const sample=hooks.signal(),running=state.status==='running',limited=state.play==='turns'||state.play==='repair',budget=state.play==='repair'?12:20;
  const metrics=state.repair?P.repairMetrics(hooks.profile(),state.repair,state.edited):null;
  put('order-count-label',t(limited?'remaining':'spent'));put('order-remaining',(limited?Math.max(0,budget-state.used):state.used).toFixed(1));put('order-match',P.similarity(hooks.profile(),state.target)+'%');$('order-progress').hidden=!limited;$('order-progress').max=budget;$('order-progress').value=budget-state.used;$('order-progress').setAttribute('aria-label',t('remaining'));
  if(metrics&&$('repair-metrics'))put('repair-metrics',repairSummary(metrics)+(metrics.success?' · '+t('repairReady'):''));
  let hint=!running?'finished':sample.state==='unknown'?'unknown':sample.state==='idle'?(hooks.rpm()>=.5?'coasting':'waiting'):hooks.rpm()>=23?'sprinting':'running';
  if(running&&sample.state!=='unknown'&&state.play==='burst')hint=!state.armed?'burstWait':sample.state==='idle'?'burstCoast':'burstRun';
  const repairHint=running&&metrics&&sample.state==='running'?(metrics.preservation<90?t('repairProtect'):repairCue(state.repair)):null;
  put('order-state',repairHint||t(hint));
  if(running&&sample.state==='unknown')put('stage-hint',t('pausedHint'));
  else if(running&&sample.state==='idle'&&hooks.rpm()<.5)put('stage-hint',t('waitingHint'));
  if(running){put('save',t('submit'));$('save').disabled=!state.edited;}
  if(state.result){
   const r=state.result,isRepair=r.play==='repair';
   put('result-source',t('practice')+' · '+t(r.play));put('result-title',t(isRepair?(r.success?'repairSuccess':'repairRetry'):r.edited?'doneTitle':'emptyTitle'));put('result-score',r.score);
   put('result-note',isRepair?repairSummary({repair:r.repairProgress,preservation:r.preservation})+(hooks.lang()==='zh'?'。 ':'. ')+t(r.edited?'repairThreshold':'empty'):t(r.edited?r.reason:'empty'));
   put('result-turns',r.used.toFixed(1)+(r.play==='turns'?' / 20':isRepair?' / 12':''));put('result-stops',r.stops);put('result-order',t(r.id));
  }
 }
 document.querySelectorAll('[data-play]').forEach(b=>b.addEventListener('click',()=>{play=b.dataset.play;render();}));
 $('open-order').addEventListener('click',open);$('start-order').addEventListener('click',begin);
 $('order-keep-first').addEventListener('click',keepCurrent);
 $('exit-order').addEventListener('click',()=>{state=null;hooks.exit();render();});
 $('result-keep').addEventListener('click',()=>{$('order-result').close();$('save').focus({preventScroll:true});});
 $('result-again').addEventListener('click',open);
 const validRecord=r=>r&&catalog.some(([id])=>id===r.id);
 return {open,begin,finish,tick,render,markEdited(){if(state?.status==='running')state.edited=true;},get active(){return !!state;},get running(){return state?.status==='running';},get canSculpt(){return !state||state.status==='running';},get result(){return state?.result||null;},clear(){state=null;hooks.exit();render();},name(record){return validRecord(record)?t(record.id):'';},caption(record,includeName=true){return validRecord(record)&&Number.isFinite(record.score)&&Number.isFinite(record.used)?`${includeName?t(record.id)+' · ':''}${record.score}% · ${record.used.toFixed(1)}${!record.play||record.play==='turns'?' / 20':record.play==='repair'?' / 12':''} ${t('unit')} · ${t(record.play||'turns')}${record.play==='repair'?' · '+t(record.success?'repairSuccess':'repairRetry'):''}`:'';}};
}


function studioGlazeSample(palette){
 const svg=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">
 <defs>
  <linearGradient id="glaze" x2="1" y2="1"><stop stop-color="${palette.accent}"/><stop offset=".54" stop-color="${palette.color}"/><stop offset="1" stop-color="#22202a"/></linearGradient>
  <linearGradient id="rim"><stop stop-color="${palette.accent}"/><stop offset="1" stop-color="${palette.color}"/></linearGradient>
 </defs>
 <ellipse cx="96" cy="153" rx="56" ry="15" fill="#101114" opacity=".6"/>
 <path d="M40 84c0 20 8 43 23 57 15 15 51 15 66 0 15-14 23-37 23-57Z" fill="url(#glaze)"/>
 <ellipse cx="96" cy="84" rx="56" ry="24" fill="url(#rim)"/>
 <ellipse cx="96" cy="85" rx="48" ry="18" fill="url(#glaze)" opacity=".78"/>
 <path d="M49 105c9 9 25 13 39 14m-35-2c8 8 20 12 33 13m-27-1c7 7 15 10 25 12" fill="none" stroke="${palette.accent}" stroke-opacity=".35" stroke-width="1.2" stroke-linecap="round"/>
 </svg>`;
 return 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
}
const COMPANIONS=Object.freeze([
 {id:'amethyst',glaze:'amethyst',name:['烟紫','Amethyst'],traits:['低彩烟紫 · 矿物釉','Muted purple · mineral glaze'],glazeName:['烟紫','Amethyst'],color:'#7e6b9b',accent:'#c5b1ff'},
 {id:'coral',glaze:'coral',name:['珊瑚橘','Coral'],traits:['暖调珊瑚橘 · 矿物釉','Warm coral · mineral glaze'],glazeName:['珊瑚橘','Coral'],color:'#c9604c',accent:'#ffb59e'},
 {id:'turquoise',glaze:'turquoise',name:['孔雀蓝','Turquoise'],traits:['深浅孔雀蓝 · 矿物釉','Deep turquoise · mineral glaze'],glazeName:['孔雀蓝','Turquoise'],color:'#248f9c',accent:'#72e4db'}
].map(item=>Object.freeze({...item,imageSrc:studioGlazeSample(item),name:Object.freeze(item.name),traits:Object.freeze(item.traits),glazeName:Object.freeze(item.glazeName)})));

// 兼容 JSON 中的整数 ID；不解析部分字符串、路径、对象或带空白的 ID。
function getCompanion(id){
 if(typeof id!=='string'&&!(typeof id==='number'&&Number.isInteger(id)))return null;
 return COMPANIONS.find(item=>item.id===String(id))||null;
}

const companionWords={
 eyebrow:['工坊配色','Studio palettes'],
 title:['选一款工坊釉色','Choose a studio glaze'],
 choose:['选择釉色','Choose a glaze color'],
 usage:['先选配色，塑形后在施釉步骤使用。','Pick a color now. Use it in the glazing step.'],
 sample:['工坊釉色样片','Studio glaze sample'],
 palette:['已选釉色','Selected glaze'],
 start:['使用这款配色','Use this palette'],
 signature:['釉色样片 · ','Glaze sample · '],
 select:['选择','Choose'],
 updated:['配色已更新为','Palette updated to'],
 failed:['这次未能更新配色，请再试一次。','The palette could not be updated. Please try again.'],
 startFailed:['暂时无法进入工作台，请再试一次。','The studio could not open. Please try again.']
};
let companionInstance=0;

function createCompanions({root,lang=()=> 'zh',selected=()=> 'amethyst',onSelect=()=>{},onStart=()=>{}}={}){
 if(!root?.ownerDocument)throw new TypeError('A companion section root is required.');
 const doc=root.ownerDocument,number=++companionInstance,listeners=[];
 const hadClass=root.classList.contains('companions-section');
 root.classList.add('companions-section');
 let disposed=false,lastRender='',selectionRequest=0;
 const text=(key)=>companionWords[key][lang()==='en'?1:0];
 const element=(tag,className,content)=>{const node=doc.createElement(tag);if(className)node.className=className;if(content!==undefined)node.textContent=content;return node;};
 const write=(node,value)=>{if(node.textContent!==value)node.textContent=value;};
 const listen=(node,type,fn)=>{node.addEventListener(type,fn);listeners.push(()=>node.removeEventListener(type,fn));};
 const shell=element('div','companions-shell');
 const portrait=element('figure','companions-portrait');
 const portraitImage=element('img','companions-character');portraitImage.width=250;portraitImage.height=250;portraitImage.decoding='async';
 const portraitCaption=element('figcaption','companions-caption');
 const roleId=element('strong','companions-id'),sample=element('span','companions-sample');
 portraitCaption.append(roleId,sample);portrait.append(portraitImage,portraitCaption);
 const copy=element('div','companions-copy'),eyebrow=element('p','companions-eyebrow'),title=element('h2','companions-title');
 title.id=`companions-title-${number}`;title.tabIndex=-1;
 const group=element('div','companions-choices');group.setAttribute('role','group');
 const choiceNodes=COMPANIONS.map(companion=>{
  const button=element('button','companions-choice');button.type='button';button.dataset.companion=companion.id;button.setAttribute('aria-pressed','false');
  const image=element('img');image.src=companion.imageSrc;image.alt='';image.width=45;image.height=45;image.decoding='async';
  const label=element('span','companions-choice-name');button.append(image,label);group.append(button);
  listen(button,'click',()=>{
   if(disposed)return;
   const request=++selectionRequest;
   try{
    const result=onSelect(companion);render();
    if(result&&typeof result.then==='function')result.then(()=>{if(!disposed&&request===selectionRequest){render();announce(companion);}},()=>{if(!disposed&&request===selectionRequest)write(status,text('failed'));});
    else announce(companion);
   }catch{if(!disposed)write(status,text('failed'));}
  });
  return {button,label,companion};
 });
 const usage=element('p','companions-usage');usage.id=`companions-usage-${number}`;group.setAttribute('aria-describedby',usage.id);copy.append(eyebrow,title,group,usage);
 const action=element('div','companions-action'),palette=element('div','companions-palette'),swatch=element('span','companions-swatch');swatch.setAttribute('aria-hidden','true');
 const paletteCopy=element('div'),paletteLabel=element('span','companions-palette-label'),paletteName=element('strong','companions-palette-name');paletteCopy.append(paletteLabel,paletteName);palette.append(swatch,paletteCopy);
 const start=element('button','companions-start');start.type='button';const startText=element('span'),arrow=element('span','companions-start-arrow','↗');arrow.setAttribute('aria-hidden','true');start.append(startText,arrow);
 const signature=element('p','companions-signature');action.append(palette,start,signature);
 const status=element('p','companions-status');status.setAttribute('role','status');status.setAttribute('aria-live','polite');status.setAttribute('aria-atomic','true');
 shell.append(portrait,copy,action,status);root.replaceChildren(shell);root.setAttribute('aria-labelledby',title.id);
 listen(start,'click',()=>{if(disposed)return;try{const result=onStart();if(result&&typeof result.then==='function')result.catch(()=>{if(!disposed)write(status,text('startFailed'));});}catch{write(status,text('startFailed'));}});
 function announce(companion){if(getCompanion(selected())?.id===companion.id)write(status,`${text('updated')} ${companion.glazeName[lang()==='en'?1:0]}`);}
 function render(){
  if(disposed)return;
  const en=lang()==='en',index=en?1:0,companion=getCompanion(selected())||COMPANIONS[0],key=`${en}/${companion.id}`;
  if(key===lastRender)return;lastRender=key;
  root.dataset.companion=companion.id;root.dataset.companionsLang=en?'en':'zh';root.style.setProperty('--companion-accent',companion.accent);root.style.setProperty('--companion-glaze',companion.color);
  if(portraitImage.getAttribute('src')!==companion.imageSrc)portraitImage.src=companion.imageSrc;
  portraitImage.alt=companion.traits[index];
  write(roleId,companion.glazeName[index]);write(sample,text('sample'));write(eyebrow,text('eyebrow'));write(title,text('title'));write(usage,text('usage'));
  group.setAttribute('aria-label',text('choose'));
  for(const item of choiceNodes){write(item.label,item.companion.glazeName[index]);item.button.setAttribute('aria-pressed',String(item.companion.id===companion.id));item.button.setAttribute('aria-label',`${text('select')} ${item.companion.glazeName[index]}`);}
  write(paletteLabel,text('palette'));write(paletteName,companion.glazeName[index]);write(startText,text('start'));write(signature,text('signature')+companion.glazeName[index]);write(status,'');
 }
 render();
 return {render,dispose(){if(disposed)return;disposed=true;selectionRequest++;for(const remove of listeners)remove();shell.remove();if(!hadClass)root.classList.remove('companions-section');root.removeAttribute('aria-labelledby');delete root.dataset.companion;delete root.dataset.companionsLang;root.style.removeProperty('--companion-accent');root.style.removeProperty('--companion-glaze');}};
}

const companionWordmarkSrc='data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI1ODQiIGhlaWdodD0iMjE2IiB2aWV3Qm94PSIwIDAgMjkyIDEwOCI+CiAgPGcgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZGRiYzc4IiBzdHJva2Utd2lkdGg9IjIuNCI+CiAgICA8ZWxsaXBzZSBjeD0iNDYiIGN5PSI1NCIgcng9IjM0IiByeT0iMjIiLz4KICAgIDxlbGxpcHNlIGN4PSI0NiIgY3k9IjU0IiByeD0iMjQiIHJ5PSIxNCIvPgogICAgPGVsbGlwc2UgY3g9IjQ2IiBjeT0iNTQiIHJ4PSIxMSIgcnk9IjYiLz4KICAgIDxwYXRoIGQ9Ik00NiAyNHYxMm0wIDM2djEyTTYgNTRoMTRtNTIgMGgxNCIvPgogIDwvZz4KICA8Y2lyY2xlIGN4PSI0NiIgY3k9IjU0IiByPSIyLjQiIGZpbGw9IiNkZGJjNzgiLz4KICA8cGF0aCBkPSJNMTAyIDI4djUyIiBzdHJva2U9IiNkZGJjNzgiIG9wYWNpdHk9Ii40NSIvPgogIDxnIGZpbGw9IiNmMWU5ZDciIGZvbnQtZmFtaWx5PSJzeXN0ZW0tdWksIHNhbnMtc2VyaWYiIGZvbnQtc2l6ZT0iMjgiIGZvbnQtd2VpZ2h0PSI2MDAiIGxldHRlci1zcGFjaW5nPSIzIj4KICAgIDx0ZXh0IHg9IjEyMCIgeT0iNTAiPldIRUVMPC90ZXh0PgogICAgPHRleHQgeD0iMTIwIiB5PSI4MCIgZmlsbD0iI2RkYmM3OCI+JmFtcDsgQ0xBWTwvdGV4dD4KICA8L2c+Cjwvc3ZnPgo=';

async function companionDecodedImage(source){
 const image=new Image();image.decoding='async';image.src=source;await image.decode();
 if(!image.naturalWidth||!image.naturalHeight)throw new Error('The artwork image is empty.');
 return image;
}

function companionCardText(context,value,x,y,{width=1060,size=24,min=16,color='#ece6f1',align='left',weight='400'}={}){
 const raw=typeof value==='string'?value.replace(/\s+/g,' ').trim():'';
 let label=raw.slice(0,400),fontSize=size;
 context.textAlign=align;context.fillStyle=color;
 const font=()=>{context.font=`${weight} ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;};font();
 while(fontSize>min&&context.measureText(label).width>width){fontSize--;font();}
 if(context.measureText(label).width>width){while(label.length&&context.measureText(label+'…').width>width)label=label.slice(0,-1);label+='…';}
 context.fillText(label,x,y);
}

function companionContain(context,image,x,y,width,height){
 const scale=Math.min(width/image.naturalWidth,height/image.naturalHeight),w=image.naturalWidth*scale,h=image.naturalHeight*scale;
 context.drawImage(image,x+(width-w)/2,y+(height-h)/2,w,h);
}

/* 只解码已保存的本地作品和已核实的打包素材；不从记录中的 URL 请求图片。 */
async function drawCompanionCard(record,{lang='zh',glazeName='',surfaceName='',orderCaption='',timeLabel=''}={}){
 if(!record||typeof record.image!=='string'||!/^data:image\/(?:png|webp|jpeg);base64,[A-Za-z0-9+/=\r\n]+$/.test(record.image))throw new TypeError('A saved local pottery image is required.');
 const en=lang==='en',companion=record.pattern?null:getCompanion(record.companionId);
 const [photo,wordmark,character]=await Promise.all([companionDecodedImage(record.image),companionDecodedImage(companionWordmarkSrc),companion?companionDecodedImage(companion.imageSrc):Promise.resolve(null)]);
 const canvas=document.createElement('canvas');canvas.width=1200;canvas.height=1500;const g=canvas.getContext('2d');if(!g)throw new Error('The artwork card could not be created.');
 const accent=companion?.accent||'#edc47e',muted='#a69aad',line='#332b3a';
 const label=(zh,english)=>en?english:zh;
 const write=(value,x,y,options)=>companionCardText(g,value,x,y,options);
 g.fillStyle='#101114';g.fillRect(0,0,1200,1500);g.strokeStyle=line;g.lineWidth=1;g.strokeRect(26.5,26.5,1147,1447);
 companionContain(g,wordmark,70,47,310,139);
 write(label('轮间 · 共同创作','Wheel & Clay · Made together'),1130,92,{width:650,size:27,min:21,align:'right'});
 write(label('仓鼠陶艺工作室','A hamster-powered pottery studio'),1130,132,{width:650,size:18,align:'right',color:muted});
 const source=label('工坊作品','STUDIO PIECE');
 write(source,1130,177,{width:650,size:18,align:'right',color:accent,weight:'500'});
 g.strokeStyle=line;g.beginPath();g.moveTo(70,217);g.lineTo(1130,217);g.stroke();

 if(character){
  g.save();g.globalCompositeOperation='lighten';companionContain(g,character,44,310,430,430);g.restore();
  write(companion.glazeName[en?1:0],70,805,{width:385,size:27,color:accent});
  write(companion.traits[en?1:0],70,843,{width:385,size:17,color:muted});
  write(label('配色灵感 · 工坊样片','Color inspiration · studio sample'),70,884,{width:385,size:18,color:muted});
  g.strokeStyle='#55425f';g.beginPath();g.moveTo(450,563);g.lineTo(498,563);g.stroke();
  write('×',474,553,{width:35,size:28,color:accent,align:'center'});
  companionContain(g,photo,508,258,622,662);
 }else{
  companionContain(g,photo,150,248,900,670);
 }
 const glaze=typeof glazeName==='string'&&glazeName.trim()?glazeName:label('陶器','Pottery');
 const finish=typeof surfaceName==='string'&&surfaceName.trim()?surfaceName:'';
 write(finish?`${glaze} · ${finish}`:glaze,1130,963,{width:character?622:1060,size:30,min:20,align:'right'});
 g.beginPath();g.moveTo(70,1010);g.lineTo(1130,1010);g.strokeStyle=line;g.stroke();


 const powerName=label('仓鼠跑轮','Hamster wheel');
 const powerDetail=label('本地模拟','Local simulation');
 const authors=[
  {x:70,label:label('跑轮动力','WHEEL POWER'),name:powerName,detail:powerDetail},
  {x:440,label:label('塑形与施釉','SHAPING & GLAZING'),name:label('你','You'),detail:label('手感，留在器形里。','Your touch, kept in clay.')},
  {x:810,label:label('配色灵感','COLOR INSPIRATION'),name:record.pattern?glaze:companion?companion.glazeName[en?1:0]:label('未记录','Not recorded'),detail:record.pattern?label('AI 辅助釉面','AI-assisted glaze'):companion?label('工坊釉色样片','Studio glaze sample'):label('保留旧作品原有身份','The original identity is preserved')}
 ];
 for(const author of authors){write(author.label,author.x,1066,{width:320,size:15,color:muted});write(author.name,author.x,1114,{width:320,size:29,min:22,color:accent});write(author.detail,author.x,1154,{width:320,size:16,min:14,color:muted});}
 g.beginPath();g.moveTo(70,1190);g.lineTo(1130,1190);g.stroke();

 const rawTurns=record.order?.used??record.turns,turns=typeof rawTurns==='number'&&Number.isFinite(rawTurns)&&rawTurns>=0?rawTurns:null;
 write(turns===null?label('陶轮圈数未记录','Pottery-wheel turns not recorded'):`${turns.toFixed(1)} ${label('陶轮圈数','pottery-wheel turns')}`,70,1240,{width:510,size:22,color:'#d3c7dc'});
 write(typeof timeLabel==='string'&&timeLabel.trim()?timeLabel:label('创作时间未记录','Creation time not recorded'),1130,1240,{width:510,size:19,align:'right',color:muted});
 if(typeof orderCaption==='string'&&orderCaption.trim())write(orderCaption,70,1291,{width:1060,size:23,min:18,color:'#d3c7dc'});
 g.beginPath();g.moveTo(70,1342);g.lineTo(1130,1342);g.stroke();
 write(label('把下一件，交给你的双手。','Make the next one yours.'),70,1395,{width:1060,size:27,min:22,color:'#ece6f1'});
 write(label('轮间工作室','Wheel & Clay studio'),70,1439,{width:680,size:16,color:muted});
 return canvas.toDataURL('image/png');
}

/* 展示旋转只消费同一马达的 RPM 与帧时长；刻印时减速定位，不倒转或瞬间交回转速。 */
const TAU=Math.PI*2;
const smooth=value=>value*value*(3-2*value);
function advanceWheelRotation(rotation,angularVelocity,rpm,dt){
 const target=Number.isFinite(rpm)&&rpm>0?rpm/60*TAU:0;
 const decay=Math.exp(-dt/.55),difference=angularVelocity-target;
 return {rotation:rotation+target*dt+difference*.55*(1-decay),angularVelocity:target+difference*decay};
}

function createEngravingSequence({alignDuration=.8,scanDuration=1.8,holdDuration=.65,targetAngle=.35-.04*TAU}={}){
 const brakeSeconds=Number.isFinite(alignDuration)&&alignDuration>=0?alignDuration:.8;
 const scanSeconds=Number.isFinite(scanDuration)&&scanDuration>0?scanDuration:1.8;
 const holdSeconds=Number.isFinite(holdDuration)&&holdDuration>=0?holdDuration:.65;
 const target=Number.isFinite(targetAngle)?targetAngle:.35-.04*TAU;
 let phase='align',progress=0,active=false,rotation=target,angularVelocity=0;
 let startAngle=target,endAngle=target,phaseElapsed=0,alignProgress=0,plan=null,reduced=false;
 const snapshot=()=>Object.freeze({phase,progress,active,rotation,angularVelocity,alignProgress,holdProgress:phase==='hold'?(holdSeconds>0?Math.min(1,phaseElapsed/holdSeconds):1):phase==='complete'?1:0});
 function reset(currentAngle=target,currentVelocity=18/60*TAU){
  rotation=startAngle=Number.isFinite(currentAngle)?currentAngle:target;
  angularVelocity=Number.isFinite(currentVelocity)?Math.max(0,currentVelocity):0;
  phase='align';phaseElapsed=0;progress=0;alignProgress=0;active=false;plan=null;reduced=false;
  return snapshot();
 }
 function planAlignment(rpm){
  const sourceVelocity=rpm/60*TAU;
  let distance=((target-startAngle)%TAU+TAU)%TAU;
  if(distance<1e-10)distance=0;
  if(distance===0&&angularVelocity===0){plan={duration:0};endAngle=startAngle;return;}
  const velocity=angularVelocity||sourceVelocity;
  const braking=velocity*brakeSeconds/2;
  // 只选择前方朝向，留足制动距离；绝不在不足一圈时靠提速或倒转赶到。
  while(distance<braking-1e-10)distance+=TAU;
  endAngle=startAngle+distance;
  plan={velocity,reference:sourceVelocity,coast:Math.max(0,(distance-braking)/velocity),brake:brakeSeconds};
  plan.duration=plan.coast+plan.brake;
 }
 function step({dt,rpm,powered=true,reducedMotion=false}={}){
  active=false;
  if(reducedMotion){phase='complete';progress=1;angularVelocity=0;alignProgress=1;reduced=true;return snapshot();}
  if(reduced||!Number.isFinite(dt)||dt<=0)return snapshot();
  const motorRpm=Number.isFinite(rpm)&&rpm>0?rpm:0;
  let remaining=Math.min(dt,.1);
  if(phase==='complete'){
   ({rotation,angularVelocity}=advanceWheelRotation(rotation,angularVelocity,motorRpm,remaining));return snapshot();
  }
  if(motorRpm<=0){angularVelocity=0;return snapshot();}
  const scanRate=Math.min(motorRpm/18,2.5);
  while(remaining>1e-12){
   if(phase==='align'){
    if(!plan)planAlignment(motorRpm);
    if(plan.duration>0){
     const rate=(motorRpm/60*TAU)/plan.reference;
     const used=Math.min(remaining,Math.max(0,plan.duration-phaseElapsed)/rate);
     phaseElapsed+=used*rate;remaining-=used;
     const coast=Math.min(phaseElapsed,plan.coast),u=plan.brake>0?Math.min(1,Math.max(0,(phaseElapsed-plan.coast)/plan.brake)):1;
     rotation=startAngle+plan.velocity*(coast+plan.brake*(u-u*u*u+.5*u*u*u*u));
     angularVelocity=plan.velocity*rate*(1-smooth(u));
     alignProgress=Math.min(1,phaseElapsed/plan.duration);
    }
    if(plan.duration===0||phaseElapsed>=plan.duration-1e-10){phase='scan';phaseElapsed=0;rotation=endAngle;angularVelocity=0;alignProgress=1;}
    else break;
   }else if(!powered){break;
   }else if(phase==='scan'){
    const used=Math.min(remaining,Math.max(0,scanSeconds-phaseElapsed)/scanRate);
    phaseElapsed+=used*scanRate;remaining-=used;progress=Math.min(1,phaseElapsed/scanSeconds);
    if(progress>=1-1e-12){phase='hold';phaseElapsed=0;progress=1;}
   }else if(phase==='hold'){
    const used=Math.min(remaining,Math.max(0,holdSeconds-phaseElapsed));
    phaseElapsed+=used;remaining-=used;
    if(phaseElapsed>=holdSeconds-1e-12){phase='complete';phaseElapsed=0;}
   }else{
    ({rotation,angularVelocity}=advanceWheelRotation(rotation,angularVelocity,motorRpm,remaining));remaining=0;
   }
  }
  active=powered&&phase==='scan'&&progress<1;
  return snapshot();
 }
 return Object.freeze({reset,step,snapshot});
}



// 首页制作只消费主场景提供的时间和动力，不创建 RAF、计时器或页面节点。
const CRAFT_PHASES=['clay','shape','glaze','engrave','complete'];
const CRAFT_DURATIONS=[.4,3.2,1.7,.8+1.8+.65];
const CRAFT_TOTAL=CRAFT_DURATIONS.reduce((sum,value)=>sum+value,0);
const craftClamp=(value,min=0,max=1)=>Math.max(min,Math.min(max,value));
const craftSmooth=value=>{const t=craftClamp(value);return t*t*(3-2*t);};
const CRAFT_ANCHORS=[[0,.56],[.05,.59],[.14,.72],[.28,.96],[.43,1.04],[.55,1.02],[.64,.92],[.72,.69],[.8,.44],[.88,.41],[.94,.48],[1,.62]];

// 保形三次插值：宽腹完整承接金印，肩部收向细颈，口沿在最后一道工序翻开。
function craftFinishedProfile(count){
 const secants=CRAFT_ANCHORS.slice(1).map((point,index)=>(point[1]-CRAFT_ANCHORS[index][1])/(point[0]-CRAFT_ANCHORS[index][0]));
 const slopes=CRAFT_ANCHORS.map((point,index)=>{
  if(index===0)return secants[0];
  if(index===CRAFT_ANCHORS.length-1)return secants.at(-1);
  const before=secants[index-1],after=secants[index];
  if(before*after<=0)return 0;
  const previousWidth=point[0]-CRAFT_ANCHORS[index-1][0],nextWidth=CRAFT_ANCHORS[index+1][0]-point[0];
  const w1=2*nextWidth+previousWidth,w2=nextWidth+2*previousWidth;
  return (w1+w2)/(w1/before+w2/after);
 });
 return Object.freeze(Array.from({length:count},(_,index)=>{
  const y=index/(count-1);let segment=0;
  while(segment<CRAFT_ANCHORS.length-2&&CRAFT_ANCHORS[segment+1][0]<y)segment++;
  const a=CRAFT_ANCHORS[segment],b=CRAFT_ANCHORS[segment+1],width=b[0]-a[0],u=(y-a[0])/width,u2=u*u,u3=u2*u;
  return craftClamp((2*u3-3*u2+1)*a[1]+(u3-2*u2+u)*width*slopes[segment]+(-2*u3+3*u2)*b[1]+(u3-u2)*width*slopes[segment+1],.24,1.23);
 }));
}

function createCraftDemo({count=129}={}){
 const size=Number.isInteger(count)&&count>=2&&count<=1025?count:129;
 const clay=Object.freeze(Array.from({length:size},(_,index)=>.56+.035*Math.sin(Math.PI*index/(size-1))));
 const finished=craftFinishedProfile(size),engraving=createEngravingSequence();
 let phaseIndex=0,phaseElapsed=0,engraveElapsed=0,rotation=0,angularVelocity=0,profile=clay,laserActive=false,reduced=false;
 let engravingState=engraving.snapshot(),lastShapeProgress=-1;

 function updateProfile(){
  if(phaseIndex===0){profile=clay;lastShapeProgress=-1;return;}
  if(phaseIndex>=2){profile=finished;return;}
  const progress=phaseElapsed/CRAFT_DURATIONS[1];
  if(progress===lastShapeProgress)return;
  lastShapeProgress=progress;
  // 形变带从下腹逐步上移；尚未触及的颈、口保持原坯，避免整件均匀缩放。
  profile=progress===0?clay:Object.freeze(clay.map((radius,index)=>{
   const y=index/(size-1),local=craftSmooth((progress-.72*y)/.28);
   return craftClamp(radius+(finished[index]-radius)*local,.24,1.23);
  }));
 }

 function snapshot(){
  const phaseProgress=phaseIndex===4?1:phaseIndex===3?craftClamp(engraveElapsed/CRAFT_DURATIONS[3]):craftClamp(phaseElapsed/CRAFT_DURATIONS[phaseIndex]);
  const completed=CRAFT_DURATIONS.slice(0,phaseIndex).reduce((sum,value)=>sum+value,0);
  return Object.freeze({
   phase:CRAFT_PHASES[phaseIndex],phaseProgress,
   progress:phaseIndex===4?1:craftClamp((completed+phaseProgress*CRAFT_DURATIONS[phaseIndex])/CRAFT_TOTAL),
   profile,heightScale:phaseIndex===0?.72:phaseIndex>=2?1:.72+.28*craftSmooth(phaseProgress),
   glazeProgress:phaseIndex<2?0:phaseIndex===2?craftSmooth(phaseProgress):1,
   laserProgress:phaseIndex<3?0:phaseIndex===3?engravingState.progress:1,
   laserActive,rotation,angularVelocity,engravingPhase:phaseIndex>=3?engravingState.phase:null,
   toolHeight:phaseIndex===1?craftClamp((phaseProgress-.14)/.72,.04,.98):null
  });
 }

 function reset(currentAngle=rotation,currentVelocity=angularVelocity){
  phaseIndex=0;phaseElapsed=0;engraveElapsed=0;lastShapeProgress=-1;profile=clay;laserActive=false;
  rotation=Number.isFinite(currentAngle)?currentAngle:0;
  angularVelocity=Number.isFinite(currentVelocity)?Math.max(0,currentVelocity):0;reduced=false;
  engravingState=engraving.reset(rotation,angularVelocity);
  return snapshot();
 }

 // 展示角只由此序列持有：阶段切换、完成和重播都不交回一个已在后台高速转动的角。
 function step({dt,rpm,powered=true,reducedMotion=false}={}){
  laserActive=false;
  if(reducedMotion){
   reduced=true;phaseIndex=4;phaseElapsed=0;engraveElapsed=CRAFT_DURATIONS[3];profile=finished;angularVelocity=0;
   engraving.reset(rotation,0);engravingState=engraving.step({reducedMotion:true});
   return snapshot();
  }
  if(reduced||!Number.isFinite(dt)||dt<=0)return snapshot();
  const motorRpm=Number.isFinite(rpm)&&rpm>0?rpm:0;
  let remaining=Math.min(dt,.1);
  const canWork=powered&&motorRpm>0,rate=Math.min(motorRpm/18,2.5);
  if(phaseIndex<3&&!canWork){
   ({rotation,angularVelocity}=advanceWheelRotation(rotation,angularVelocity,motorRpm,remaining));return snapshot();
  }
  while(remaining>1e-12&&phaseIndex<3){
   const duration=CRAFT_DURATIONS[phaseIndex],used=Math.min(remaining,Math.max(0,duration-phaseElapsed)/rate);
   ({rotation,angularVelocity}=advanceWheelRotation(rotation,angularVelocity,motorRpm,used));
   phaseElapsed=Math.min(duration,phaseElapsed+used*rate);remaining-=used;
   if(phaseElapsed>=duration-1e-12){
    phaseIndex++;phaseElapsed=0;
    if(phaseIndex===3){engraveElapsed=0;engravingState=engraving.reset(rotation,angularVelocity);}
   }
  }
  if(phaseIndex>=3&&remaining>1e-12){
   engravingState=engraving.step({dt:remaining,rpm:motorRpm,powered:canWork});
   rotation=engravingState.rotation;angularVelocity=engravingState.angularVelocity;laserActive=engravingState.active;
   // 总进度跟随实际对正与扫描阶段，不再假定任意朝向都能在 0.28 秒完成。
   const stage=engravingState.phase;
   engraveElapsed=stage==='align'?.8*engravingState.alignProgress:stage==='scan'?.8+1.8*engravingState.progress:stage==='hold'?.8+1.8+.65*engravingState.holdProgress:CRAFT_DURATIONS[3];
   if(stage==='complete'){phaseIndex=4;phaseElapsed=0;laserActive=false;}
  }
  updateProfile();return snapshot();
 }

 return Object.freeze({reset,step,snapshot});
}

/* 两个小轮以各自真实角速度运动；详细读数按需展开，不抢作品的舞台。 */
let powerLinkSerial=0;
function createPowerLink({root,lang=()=> 'en',inputId,outputId}={}){
 const id=`wheel-link-${++powerLinkSerial}`;
 const labels={wheel:['你的陶轮','YOUR WHEEL'],details:['查看动力传动','View wheel transmission'],
  input:['仓鼠跑轮','Hamster wheel'],output:['陶轮','Pottery wheel'],unit:['转 / 分','RPM'],
  sim:['模拟跑轮','Simulated wheel'],rest:['跑轮休息中','Wheel at rest'],

  title:['它的动力，你的节奏。','His energy. Your rhythm.'],
  note:['跑轮经过柔和减速，留给双手塑形的时间。','A gentler transmission gives your hands time to shape.'],
 };
 const t=k=>labels[k][lang()==='zh'?0:1],q=s=>root.querySelector(s);
 root.classList.add('power-link');
 root.innerHTML=`<button type="button" class="power-link-trigger" aria-expanded="false" aria-controls="${id}">
  <span class="power-mechanism" aria-hidden="true"><svg viewBox="0 0 190 65" fill="none">
   <defs><linearGradient id="${id}-metal" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#d4c49b"/><stop offset=".45" stop-color="#5a5547"/><stop offset="1" stop-color="#aaa083"/></linearGradient></defs>
   <path class="power-belt" d="M32 13 145 5A23 23 0 0 1 145 51L32 43A15 15 0 0 1 32 13Z"/>
   <path class="power-flow" pathLength="100" d="M32 13 145 5A23 23 0 0 1 145 51L32 43A15 15 0 0 1 32 13Z"/>
   <circle cx="32" cy="28" r="15" fill="#131617" stroke="url(#${id}-metal)"/>
   <circle cx="32" cy="28" r="11.5" stroke="#77705a" stroke-width=".6"/>
   <g class="power-input-rotor"><path d="M32 14v4m0 20v4M18 28h4m20 0h4" stroke="#b7a67e" stroke-width="1"/><circle cx="32" cy="13" r="2" fill="#efca78"/></g>
   <image href="assets/hamster.svg" x="21" y="20" width="22" height="17"/>
   <circle cx="145" cy="28" r="23" fill="#151d1e" stroke="url(#${id}-metal)"/>
   <circle cx="145" cy="28" r="19" stroke="#618880" stroke-width=".7"/>
   <circle cx="145" cy="28" r="14" stroke="#51716c" stroke-width=".5"/>
   <g class="power-output-rotor"><path d="M145 8v5m0 30v5M125 28h5m30 0h5" stroke="#9ebfb2" stroke-width="1"/><circle cx="145" cy="8" r="2.2" fill="#c6ded0"/><path d="M145 18v20m-10-10h20" stroke="#799b8f" stroke-width=".5"/></g>
   <circle cx="145" cy="28" r="2.5" fill="#b4c8b9"/>
  </svg><span class="power-link-legend"><span class="power-input-legend"></span><span class="power-wheel-name"></span></span></span>
  <span class="power-link-copy"><span class="power-link-status"></span><span class="power-link-hint">↗</span></span>
 </button><div class="power-link-popover" id="${id}" hidden><p class="power-link-title"></p>
 <div class="power-link-facts"><div><span class="power-input-name"></span><strong class="power-raw" ${inputId?`id="${inputId}"`:''}>—</strong><small class="power-unit"></small></div><span class="power-fact-arrow" aria-hidden="true">→</span><div><span class="power-output-name"></span><strong class="power-actual" ${outputId?`id="${outputId}"`:''}>—</strong><small class="power-unit"></small></div></div>
 <p class="power-link-note"></p></div>`;
 const button=q('button'),panel=q('.power-link-popover'),inputRotor=q('.power-input-rotor'),outputRotor=q('.power-output-rotor'),flow=q('.power-flow');
 let inputAngle=0,outputAngle=0,elapsed=0,last={},actual=0;
 const reduced=window.matchMedia('(prefers-reduced-motion: reduce)');
 function close(){panel.hidden=true;button.setAttribute('aria-expanded','false');}
 function focusOut(event){if(event.relatedTarget&&!root.contains(event.relatedTarget))close();}
 function outside(event){if(!root.contains(event.target))close();}
 function escape(event){if(event.key==='Escape'&&!panel.hidden&&root.contains(event.target)){close();button.focus();}}
 button.addEventListener('click',()=>{panel.hidden=!panel.hidden;button.setAttribute('aria-expanded',String(!panel.hidden));render(last,actual);});
 root.addEventListener('focusout',focusOut);document.addEventListener('pointerdown',outside);document.addEventListener('keydown',escape);
 function render(signal={},speed=actual){
  last=signal;actual=speed;
  const sourceState=signal.sourceState??signal.state??'unknown',raw=signal.sourceRpm===undefined?signal.rpm:signal.sourceRpm;
  const unknown=sourceState==='unknown';
  root.dataset.state=sourceState;root.dataset.mode='sim';
  button.setAttribute('aria-label',t('details'));q('.power-wheel-name').textContent=t('wheel');q('.power-input-legend').textContent=t('input');q('.power-link-title').textContent=t('title');
  q('.power-input-name').textContent=t('input');q('.power-output-name').textContent=t('output');q('.power-link-note').textContent=t('note');
  for(const unit of root.querySelectorAll('.power-unit'))unit.textContent=t('unit');
  q('.power-raw').textContent=unknown||!Number.isFinite(raw)?'—':raw.toFixed(1);
  q('.power-actual').textContent=signal.state==='unknown'?'—':Math.max(0,speed).toFixed(1);
  q('.power-link-status').textContent=t(sourceState==='idle'?'rest':'sim');

  root.dataset.sensorRpm=Number.isFinite(raw)?String(raw):'';root.dataset.outputRpm=String(speed);
 }
 function tick(dt,speed){
  actual=speed;const raw=last.sourceRpm===undefined?last.rpm:last.sourceRpm;
  const input=Number.isFinite(raw)&&((last.sourceState??last.state)==='running')&&last.state!=='unknown'?raw:0;
  const delta=Math.max(0,Math.min(.1,dt||0));
  if(!reduced.matches){
   inputAngle=(inputAngle+input*6*delta)%360;outputAngle=(outputAngle+Math.max(0,speed)*6*delta)%360;
   inputRotor.setAttribute('transform',`rotate(${inputAngle.toFixed(3)} 32 28)`);outputRotor.setAttribute('transform',`rotate(${outputAngle.toFixed(3)} 145 28)`);
   flow.style.strokeDashoffset=String(-inputAngle/3.6);
  }
  root.dataset.inputAngle=inputAngle.toFixed(3);root.dataset.outputAngle=outputAngle.toFixed(3);root.dataset.outputRpm=String(speed);
  elapsed+=delta;if(elapsed>=.25){elapsed%=.25;q('.power-actual').textContent=last.state==='unknown'?'—':Math.max(0,speed).toFixed(1);}
 }
 render();
 return {render,tick,close,dispose(){root.removeEventListener('focusout',focusOut);document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',escape);}};
}




function createHome({root,lang=()=> 'zh',createStudio,onEnter=()=>{},onSimChange=()=>{}}={}){
 if(!root)throw new Error('Home root is required');
 const words={
  eyebrow:['仓鼠驱动的创作游乐场','A HAMSTER-POWERED PLAYGROUND'],
  title:['它来跑。','HE RUNS.'],titleAccent:['你创造。','YOU CREATE.'],
  lead:['它跑轮，你塑形。\n选一款釉色，留下一件独一无二的陶器。','He runs. You shape.\nChoose a glaze and keep a piece of your own.'],

  simulationLabel:['控制模拟动力','Control simulated power'],run:['跑动','Run'],rest:['休息','Rest'],

  simSignal:['模拟仓鼠跑轮','Simulated hamster wheel'],



  simUnknown:['模拟动力尚未就绪','Simulation is not ready yet'],
  enter:['开始你的创作','MAKE YOURS'],study:['创作演示','CREATION DEMO'],replay:['重播演示','Replay demo'],powered:['转盘的动力来源','POWER SOURCE'],proof:['把跑动变成作品。','From running to remarkable.'],
  laserUnavailable:['预览不可用','Preview unavailable'],demoClay:['素坯就位','Fresh clay'],demoShape:['正在塑形','Shaping'],demoGlaze:['流动上釉','Glazing'],demoEngrave:['激光刻印','Laser engraving'],demoDone:['作品完成','Made on the wheel'],laserPaused:['等待动力','Awaiting power'],
  markLabel:['陶轮印记','Pottery wheel seal'],
  hamsterWheel:['仓鼠跑轮','Hamster wheel'],potteryWheel:['陶艺转盘','Pottery wheel'],gearedDrive:['减速传动','Geared drive'],simRpm:['模拟轮速','Simulated speed'],rpmUnit:['转 / 分','RPM'],
  workshopRunning:['工坊开工中','The studio is running'],workshopIdle:['工坊休息中','The studio is resting'],workshopUnknown:['等待跑轮信号','Waiting for wheel data'],workshopCoasting:['陶轮正在减速','Pottery wheel coasting'],
  piece:['你的器物','Your piece'],pieceLabel:['由跑轮动力驱动的三维制作演示：塑形、施釉、刻印','A wheel-powered 3D creation demo: shape, glaze, engrave'],
  loading:['陶器正在就位','Preparing your piece'],unavailable:['陶器暂时无法显示','The piece could not be displayed'],
  runningStory:['轮子一转，泥土有了主意。','A little movement. A new idea in clay.'],
  idleStory:['轮子停了。工坊跟着歇一会。','The wheel rests. So does the studio.'],
  unknownStory:['信号未确认，陶轮先停一会。','No confirmed signal. The pottery wheel waits.'],
  community:['轮间工作室','Wheel & Clay studio'],

 };
 const getLang=()=>typeof lang==='function'?lang():lang,t=key=>words[key][getLang()==='en'?1:0],listeners=[];
 const listen=(target,type,handler,options)=>{target.addEventListener?.(type,handler,options);listeners.push(()=>target.removeEventListener?.(type,handler,options));};
 const put=(element,value)=>{const text=String(value);if(element.textContent!==text)element.textContent=text;};
 root.classList.add('home-intro');root.setAttribute('aria-labelledby','home-title');
 root.innerHTML=`<div class="home-shell">
  <div class="home-main">
   <div class="home-copy">
    <div class="home-signature"><p class="home-eyebrow" data-home-text="eyebrow"></p></div>
    <h1 class="home-title" id="home-title" tabindex="-1"><span data-home-text="title"></span><em data-home-text="titleAccent"></em></h1>
    <div class="home-author">
     <div class="home-source" role="img"><span class="home-hamster" aria-hidden="true"></span></div>
     <div><p class="home-credit"><strong data-home-text="hamsterWheel"></strong><span data-home-text="powered"></span></p><p class="home-lead" data-home-text="lead"></p></div>
    </div>
   </div>
   <div class="home-art">
    <div class="home-stage-light" aria-hidden="true"></div>
    <div class="home-study-caption"><span><i class="home-step-number" aria-hidden="true">01</i><span data-home-text="study"></span></span><div class="home-etch-controls"><span class="home-etch-status" role="status" aria-live="polite"></span><button type="button" class="home-replay"><span data-home-text="replay"></span><span aria-hidden="true">↺</span></button></div></div>
    <div class="home-workpiece"><canvas class="home-canvas" id="home-scene" role="img"></canvas><div class="home-preview-fallback"><p class="home-fallback-text" data-home-text="loading"></p></div></div>
    <div class="home-reveal-track" aria-hidden="true"><span class="home-rotor"></span></div>
   </div>
  </div>
  <div class="home-foot">
   <div class="home-power-controls">

    <div class="home-source-info"><div class="home-power-link"></div><span class="home-motor-state" hidden></span><p class="home-signal" id="home-wheel-signal" role="status" aria-live="polite"></p></div>
   </div>
   <div class="home-sim-controls" role="group" hidden><button type="button" data-home-sim="steady" aria-pressed="false"><span aria-hidden="true">▶</span><span data-home-text="run"></span></button><button type="button" data-home-sim="rest" aria-pressed="false"><span aria-hidden="true">Ⅱ</span><span data-home-text="rest"></span></button></div>
   <button type="button" class="home-enter" id="home-enter"><span data-home-text="enter"></span><span aria-hidden="true">↗</span></button>
  </div>
 </div>`;
 const $=selector=>root.querySelector(selector);
 const powerLink=createPowerLink({root:$('.home-power-link'),lang:getLang});
 const canvas=$('.home-canvas'),art=$('.home-art'),rotor=$('.home-rotor'),signal=$('.home-signal'),rpmLabel=$('.power-raw'),potteryRpmLabel=$('.power-actual'),motorState=$('.home-motor-state'),simControls=$('.home-sim-controls'),fallbackText=$('.home-fallback-text'),etchStatus=$('.home-etch-status');
 const simButtons=[...root.querySelectorAll('[data-home-sim]')],textNodes=[...root.querySelectorAll('[data-home-text]')];
 const demo=createCraftDemo({count:window.Pottery.COUNT});
 let demoState=demo.snapshot(),appliedProfile=null,demoGlaze='turquoise';
 let preview=null,enabled=true,inView=false,disposed=false,lastMotion='stopped',motionUiElapsed=.25,lastSignalStep=-1;
 let lastSignal={state:'unknown',mode:'sim',rpm:null,potteryRpm:null,observedAt:null};
 const motion=window.matchMedia('(prefers-reduced-motion: reduce)');
 const number=value=>typeof value==='number'&&Number.isFinite(value)?value:null;
 const setAttribute=(element,key,value)=>{const text=String(value);if(element.getAttribute(key)!==text)element.setAttribute(key,text);};
 function motorCaption(speed=preview?.rpm||0){return root.dataset.preview==='unavailable'?'laserUnavailable':lastSignal.state==='unknown'?'workshopUnknown':lastSignal.state==='idle'&&speed>=.15&&demoState.phase==='complete'?'workshopCoasting':lastSignal.state==='running'?'workshopRunning':'workshopIdle';}
 function onTick(rpm,dt){
  if(disposed||!enabled||!inView||document.hidden)return;
  const speed=Number.isFinite(rpm)?Math.max(0,rpm):0;
  const delta=Math.min(.1,Math.max(0,dt||0));
  applyDemo(demo.step({dt:delta,rpm:speed,powered:lastSignal.state==='running',reducedMotion:motion.matches}));
  powerLink.tick(delta,demoState.angularVelocity*60/(Math.PI*2));
  // 塑形阶段更新同一旋转体；上釉/刻印只更新 uniform。动力读数每秒最多更新四次。
  motionUiElapsed+=delta;if(motionUiElapsed<.25)return;motionUiElapsed%=.25;
  const signalStep=Math.round(Math.min(1,speed/10)*20);
  if(signalStep!==lastSignalStep){lastSignalStep=signalStep;root.style.setProperty('--home-signal',String(signalStep/20));}
  const nextMotion=speed<.015?'stopped':lastSignal.state==='running'?'moving':'coasting';
  if(nextMotion!==lastMotion){lastMotion=nextMotion;root.dataset.motion=nextMotion;}
  put(motorState,t(motorCaption(speed)));put(potteryRpmLabel,lastSignal.state==='unknown'?'—':(demoState.angularVelocity*60/(Math.PI*2)).toFixed(1));root.dataset.potteryRpm=String(demoState.angularVelocity*60/(Math.PI*2));
 }
 function demoCaption(){return root.dataset.preview==='unavailable'?'laserUnavailable':demoState.phase==='complete'?'demoDone':lastSignal.state!=='running'?'laserPaused':({clay:'demoClay',shape:'demoShape',glaze:'demoGlaze',engrave:'demoEngrave'}[demoState.phase]||'demoClay');}
 function applyDemo(state){
  demoState=state;
  if(preview){
   if(!appliedProfile||state.profile.some((value,index)=>value!==appliedProfile[index])){preview.setProfile(state.profile,'vase');appliedProfile=state.profile;}
   preview.setPresentationHeight?.(state.heightScale);
   preview.setGlazeReveal(state.glazeProgress);
   preview.setPresentationRotation?.(state.rotation);
   preview.setLaserEngraving?.(state.laserProgress,state.laserActive);
  }
  const scale=`scaleX(${state.progress})`;if(rotor.style.transform!==scale)rotor.style.transform=scale;
  setAttribute(root,'data-demo-phase',state.phase);
  setAttribute(root,'data-demo-progress',state.progress.toFixed(4));
  setAttribute(root,'data-engraving-phase',state.laserActive?'scan':state.engravingPhase||state.phase);
  setAttribute(root,'data-reveal-complete',state.phase==='complete');
  put($('.home-step-number'),state.phase==='glaze'?'02':['engrave','complete'].includes(state.phase)?'03':'01');
  put(etchStatus,t(demoCaption()));
 }
 function initializePreview(){
  if(preview||disposed||root.dataset.preview==='unavailable')return;
  const bounds=canvas.getBoundingClientRect();if(bounds.width<2||bounds.height<2)return;
  try{
   preview=createStudio(canvas,{animatedPreview:true,transparentBackground:true,presentationEntrance:true,heroLighting:true,heroPlatform:true,heroLaser:true,heroReveal:true,heroCraft:true,background:'#101114',sealUrl:'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzODQiIGhlaWdodD0iMjg4IiB2aWV3Qm94PSIwIDAgOTYgNzIiPgogIDxnIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2Y3ZDQ4YiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIj4KICAgIDxlbGxpcHNlIGN4PSI0OCIgY3k9IjM3IiByeD0iMzgiIHJ5PSIyNCIgc3Ryb2tlLXdpZHRoPSIzIi8+CiAgICA8ZWxsaXBzZSBjeD0iNDgiIGN5PSIzNyIgcng9IjI2IiByeT0iMTUiIHN0cm9rZS13aWR0aD0iMiIvPgogICAgPGVsbGlwc2UgY3g9IjQ4IiBjeT0iMzciIHJ4PSIxMyIgcnk9IjciIHN0cm9rZS13aWR0aD0iMiIvPgogICAgPHBhdGggZD0iTTQ4IDZ2MTRNNDggNTR2MTJNMyAzN2gxNG02MiAwaDE0IiBzdHJva2Utd2lkdGg9IjMiLz4KICA8L2c+CiAgPGVsbGlwc2UgY3g9IjQ4IiBjeT0iMzciIHJ4PSIzIiByeT0iMiIgZmlsbD0iI2Y3ZDQ4YiIvPgo8L3N2Zz4K',onTick,onReady(){root.dataset.preview='ready';}});
   preview.setPhase('glaze');preview.setGlaze(demoGlaze);preview.setSurface('flow');preview.setFinish(.78);preview.setRpm(lastSignal.state==='running'?lastSignal.potteryRpm||0:0);preview.setPresentationView?.(.35,.12);preview.setPresentationScale?.(1.08);applyDemo(demo.step({dt:0,rpm:0,powered:false,reducedMotion:motion.matches}));
  }catch(error){root.dataset.preview='unavailable';fallbackText.dataset.homeText='unavailable';put(fallbackText,t('unavailable'));$('.home-replay').disabled=true;put(etchStatus,t('laserUnavailable'));put(motorState,t('laserUnavailable'));}
 }
 function syncVisibility(){
  const show=enabled&&inView&&!document.hidden&&!disposed&&root.dataset.preview!=='unavailable';
  root.dataset.motionActive=String(show);if(show)initializePreview();preview?.setVisible(show);
 }
 const header=root.ownerDocument.querySelector('.header'),visibilityTargets=[canvas,$('.home-source')],visibleParts=new Map();
 let observer=null,headerInset=-1;
 function observeVisibleCanvas(){
  const inset=Math.ceil(header?.getBoundingClientRect().height||84);
  if(root.style.getPropertyValue('--home-header')!==`${inset}px`)root.style.setProperty('--home-header',`${inset}px`);
  if(typeof IntersectionObserver!=='function'){
   inView=visibilityTargets.some(target=>{const bounds=target.getBoundingClientRect();return bounds.bottom>inset&&bounds.top<window.innerHeight&&bounds.right>0&&bounds.left<window.innerWidth;});syncVisibility();return;
  }
  if(observer&&inset===headerInset)return;
  observer?.disconnect();headerInset=inset;visibleParts.clear();
  // 只观察两处真正运动的画面，扣除 sticky header；任一可见时保留同源动画。
  observer=new IntersectionObserver(entries=>{for(const entry of entries)visibleParts.set(entry.target,entry.isIntersecting&&entry.intersectionRatio>0);inView=[...visibleParts.values()].some(Boolean);syncVisibility();},{rootMargin:`-${inset}px 0px 0px 0px`,threshold:[0,.001]});
  for(const target of visibilityTargets)observer.observe(target);
 }
 observeVisibleCanvas();
 const sizeObserver=typeof ResizeObserver==='function'?new ResizeObserver(()=>{observeVisibleCanvas();if(enabled&&inView&&!document.hidden)syncVisibility();}):null;sizeObserver?.observe(canvas);if(header)sizeObserver?.observe(header);
 if(typeof IntersectionObserver!=='function')listen(window,'scroll',observeVisibleCanvas,{passive:true});
 listen(document,'visibilitychange',syncVisibility);
 listen(motion,'change',()=>{root.dataset.reducedMotion=String(motion.matches);if(motion.matches)applyDemo(demo.step({dt:0,rpm:0,powered:false,reducedMotion:true}));$('.home-replay').disabled=motion.matches||root.dataset.preview==='unavailable';});
 listen(canvas,'webglcontextlost',()=>{root.dataset.preview='unavailable';fallbackText.dataset.homeText='unavailable';preview?.setVisible(false);$('.home-replay').disabled=true;put(fallbackText,t('unavailable'));put(etchStatus,t('laserUnavailable'));put(motorState,t('laserUnavailable'));});

 for(const button of simButtons)listen(button,'click',()=>{if(lastSignal.mode==='sim')onSimChange(button.dataset.homeSim);});
 listen($('#home-enter'),'click',()=>onEnter());
 listen($('.home-replay'),'click',()=>{if(motion.matches)return;demo.reset(preview?.presentationAngle,demoState.angularVelocity);applyDemo(demo.snapshot());});
 function renderSignal(){
  const simulated=lastSignal.mode==='sim',state=lastSignal.state,unknown=state==='unknown';
  setAttribute(root,'data-power-mode',lastSignal.mode);setAttribute(root,'data-wheel-state',state);if(simControls.hidden===simulated)simControls.hidden=!simulated;

  for(const button of simButtons)setAttribute(button,'aria-pressed',simulated&&(button.dataset.homeSim==='rest'?state==='idle':state==='running'));
  put(signal,t('simSignal'));setAttribute(signal,'data-state',state);
  put(potteryRpmLabel,unknown?'—':(demoState.angularVelocity*60/(Math.PI*2)).toFixed(1));
  setAttribute(root,'data-sensor-rpm',lastSignal.rpm);setAttribute(root,'data-pottery-target-rpm',unknown?'':lastSignal.potteryRpm);
  put(motorState,t(motorCaption()));powerLink.render(lastSignal,demoState.angularVelocity*60/(Math.PI*2));
  if(state!=='running')applyDemo(demo.step({dt:0,rpm:0,powered:false,reducedMotion:motion.matches}));
  put(etchStatus,t(demoCaption()));



 }
 function render(){
  for(const element of textNodes)put(element,t(element.dataset.homeText));
  root.dataset.homeLang=getLang()==='en'?'en':'zh';root.lang=getLang()==='en'?'en':'zh-CN';root.dataset.reducedMotion=String(motion.matches);
  simControls.setAttribute('aria-label',t('simulationLabel'));$('.home-source').setAttribute('aria-label',t('markLabel'));canvas.setAttribute('aria-label',t('pieceLabel'));
  $('.home-replay').disabled=motion.matches||root.dataset.preview==='unavailable';
  renderSignal();
 }
 render();
 return {
  render,setLang(value){lang=value;render();},
  setVisible(value){const next=!!value;if(enabled===next)return;enabled=next;syncVisibility();},
  setSignal(value={}){
   let state=['running','idle'].includes(value.state)?value.state:'unknown';
   if(state==='running'&&(number(value.rpm)===null||value.rpm<0))state='unknown';
   const rpm=state==='unknown'?null:state==='idle'?0:Math.max(0,value.rpm),potteryRpm=window.Pottery.potteryDrive(rpm);


   lastSignal={...value,state,mode:'sim',rpm,potteryRpm};
   preview?.setRpm(state==='running'?potteryRpm:0);renderSignal();
  },
  setPalette(value){if(typeof value!=='string'||!value||value===demoGlaze)return;demoGlaze=value;preview?.setGlaze(value);},
  dispose(){if(disposed)return;disposed=true;observer?.disconnect();sizeObserver?.disconnect();listeners.splice(0).forEach(remove=>remove());powerLink.dispose();preview?.dispose();}
 };
}




// 二进制白名单避免自由文本/HTML，固定长度在解码前限制输入。
const PIECE_FORMS=['vase','column','bowl'],PIECE_COMPANIONS=[null,'turquoise','coral','amethyst'];
const PIECE_COUNT=129,PIECE_BYTES=270,PIECE_PAYLOAD_LENGTH=360;
function cleanPieceRecord(record){
 if(!record||!Array.isArray(record.profile)||record.profile.length!==PIECE_COUNT||!record.profile.every(v=>typeof v==='number'&&Number.isFinite(v)&&v>=.24&&v<=1.23))return null;
 if(!PIECE_FORMS.includes(record.form)||!GLAZES.some(g=>g.id===record.glaze)||!FINISHES.some(s=>s.id===(record.surface??'glossy')))return null;
 const finish=record.finish??.72;if(typeof finish!=='number'||!Number.isFinite(finish)||finish<0||finish>1)return null;
 const hadSim=record.hadSim===true||record.order?.hadSim===true?true:record.hadSim===false?false:null;
 return {pattern:validPattern(record.pattern)?record.pattern:0,profile:record.profile.map(v=>Math.round(v*10000)/10000),form:record.form,glaze:record.glaze,surface:record.surface??'glossy',finish:Math.round(finish*1000)/1000,hadSim,companionId:getCompanion(record.companionId)?.id||null};
}
function encodePiece(record){
 const p=cleanPieceRecord(record);if(!p)return null;
 const bytes=new Uint8Array(PIECE_BYTES),view=new DataView(bytes.buffer);
 bytes.set([87,67,1,PIECE_FORMS.indexOf(p.form),GLAZES.findIndex(g=>g.id===p.glaze),FINISHES.findIndex(s=>s.id===p.surface),p.hadSim===true?1:p.hadSim===false?2:0,PIECE_COMPANIONS.indexOf(p.companionId)]);
 view.setUint16(8,Math.round(p.finish*1000));view.setUint16(10,p.pattern);
 p.profile.forEach((v,i)=>view.setUint16(12+i*2,Math.round(v*10000)));
 return btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_');
}
function decodePiece(payload){
 if(typeof payload!=='string'||payload.length!==PIECE_PAYLOAD_LENGTH||!/^[A-Za-z0-9_-]+$/.test(payload))return null;
 try{
  const raw=atob(payload.replace(/-/g,'+').replace(/_/g,'/'));
  if(raw.length!==PIECE_BYTES)return null;
  const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0)),view=new DataView(bytes.buffer);
  if(bytes[0]!==87||bytes[1]!==67||bytes[2]!==1||bytes[3]>=PIECE_FORMS.length||bytes[4]>=GLAZES.length||bytes[5]>=FINISHES.length||bytes[6]>2||bytes[7]>=PIECE_COMPANIONS.length||(view.getUint16(10)!==0&&!validPattern(view.getUint16(10))))return null;
  return cleanPieceRecord({pattern:view.getUint16(10),profile:Array.from({length:PIECE_COUNT},(_,i)=>view.getUint16(12+i*2)/10000),form:PIECE_FORMS[bytes[3]],glaze:GLAZES[bytes[4]].id,surface:FINISHES[bytes[5]].id,finish:view.getUint16(8)/1000,hadSim:bytes[6]===1?true:bytes[6]===2?false:null,companionId:PIECE_COMPANIONS[bytes[7]]});
 }catch{return null;}
}
function readPieceHash(hash){return typeof hash==='string'&&hash.startsWith('#piece=')?decodePiece(hash.slice(7)):null;}
function buildPieceUrl(record,lang='en',pageUrl=globalThis.location?.href){
 const payload=encodePiece(record);
 if(!payload||!pageUrl)return null;
 try{
  const url=new URL(pageUrl);
  const host=url.hostname.replace(/\.$/,'');
  if(url.protocol!=='https:'||url.username||url.password||!host.includes('.')||!/[a-z]/i.test(host)||/\.(?:localhost|local|test|internal|example|invalid)$/i.test(host))return null;
  url.search='?lang='+(lang==='zh'?'zh':'en');
  url.hash='piece='+payload;
  return url.href;
 }catch{return null;}
}

const pieceWords={
 kicker:['来自轮间工作室','FROM THE WHEEL & CLAY STUDIO'],title:['一圈一圈。\n独此一件。','Little steps.\nOne of a kind.'],
 subtitle:['一只仓鼠给动力，一双手把陶土塑成了这件作品。','Shaped by hand on a hamster-powered wheel.'],
 sim:['工坊共创','STUDIO PIECE'],
 finish:['釉面','FINISH'],muse:['配色灵感','PALETTE MUSE'],explore:['拖动旋转 · 方向键也可查看','Drag to explore · arrow keys work too'],
 canvas:['分享的三维陶器，只读。拖动或使用方向键旋转查看。','Shared pottery, read-only. Drag or use arrow keys to orbit.'],
 make:['开始我的创作 ↗','MAKE YOURS ↗'],reset:['复位视角','Reset view'],loading:['正在展出这件作品…','Unwrapping this piece…'],
 badTitle:['链接不完整。','This link is incomplete.'],badBody:['这件作品暂时无法打开。可以请创作者重新复制作品链接。','Ask its maker to copy the piece link again.'],
 graphicTitle:['需要图形加速。','A little graphics power, please.'],graphicBody:['请在支持 WebGL 的浏览器中打开，或开启硬件加速后重试。','Open this in a WebGL-compatible browser with graphics acceleration enabled.'],
};
function createPieceView({root,lang=()=> 'en',createStudio,onMakeYours}={}){
 if(!root)throw new TypeError('Shared piece view needs a root');
 const doc=root.ownerDocument,label=key=>pieceWords[key][lang()==='zh'?0:1];
 let record=null,scene=null,shown=false,loading=false,failed=false,drag=null,pendingInit=false,disposed=false;
 const intro=doc.createElement('div');intro.className='piece-intro';
 const kicker=doc.createElement('p'),title=doc.createElement('h1'),description=doc.createElement('p'),badge=doc.createElement('span'),details=doc.createElement('div'),make=doc.createElement('button');
 kicker.className='piece-kicker';title.id='shared-piece-title';title.tabIndex=-1;description.className='piece-description';badge.className='piece-source';details.className='piece-material';make.type='button';make.className='piece-make';make.id='shared-make-yours';
 intro.append(kicker,title,description,badge,details,make);
 const materials=doc.createElement('p');
 materials.className='piece-material-line';
 details.append(materials);
 const stage=doc.createElement('div');stage.className='piece-stage';const canvas=doc.createElement('canvas');canvas.id='shared-piece-canvas';canvas.tabIndex=0;canvas.setAttribute('role','img');
 const status=doc.createElement('p');status.className='piece-view-status';status.setAttribute('role','status');status.setAttribute('aria-live','polite');
 const bottom=doc.createElement('div');bottom.className='piece-view-controls';const hint=doc.createElement('span'),reset=doc.createElement('button');reset.type='button';reset.id='shared-reset-view';bottom.append(hint,reset);stage.append(canvas,status,bottom);root.append(intro,stage);
 root.setAttribute('aria-labelledby',title.id);
 function render(){
  kicker.textContent=label('kicker');title.textContent=label(!record?'badTitle':failed?'graphicTitle':'title');description.textContent=label(!record?'badBody':failed?'graphicBody':'subtitle');make.textContent=label('make');badge.textContent=label('sim');badge.hidden=!record;
  const choice=record&&GLAZES.find(g=>g.id===record.glaze),finish=record&&FINISHES.find(s=>s.id===record.surface),idx=lang()==='zh'?0:1;
  const paletteName=getCompanion(record?.companionId)?.glazeName[idx];
  materials.textContent=record?[choice.name[idx],finish.name[idx],paletteName?label('muse')+' · '+paletteName:''].filter(Boolean).join('  /  '):'';
  details.hidden=!record;
  canvas.setAttribute('aria-label',label('canvas'));canvas.hidden=!record||failed;hint.textContent=label('explore');reset.textContent=label('reset');bottom.hidden=!record||failed;status.textContent=loading?label('loading'):'';status.hidden=!loading;
  root.dataset.pieceState=loading?'loading':!record?'invalid':failed?'unavailable':'ready';
 }
 function show(hash){
  return showRecord(readPieceHash(hash));
 }
 function showRecord(next){
  if(disposed)return false;
  record=cleanPieceRecord(next);failed=false;loading=!!record;drag=null;
  scene?.setVisible(false);render();if(record)queueRender();return !!record;
 }
 function queueRender(){
  if(disposed||pendingInit)return;pendingInit=true;
  requestAnimationFrame(()=>{
   pendingInit=false;if(disposed||!shown||!record)return;
   try{
    if(!scene)scene=createStudio(canvas,{presentationOnly:true,animatedPreview:true,heroLighting:true,heroPlatform:true,background:'#101114',sealUrl:'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzODQiIGhlaWdodD0iMjg4IiB2aWV3Qm94PSIwIDAgOTYgNzIiPgogIDxnIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2Y3ZDQ4YiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIj4KICAgIDxlbGxpcHNlIGN4PSI0OCIgY3k9IjM3IiByeD0iMzgiIHJ5PSIyNCIgc3Ryb2tlLXdpZHRoPSIzIi8+CiAgICA8ZWxsaXBzZSBjeD0iNDgiIGN5PSIzNyIgcng9IjI2IiByeT0iMTUiIHN0cm9rZS13aWR0aD0iMiIvPgogICAgPGVsbGlwc2UgY3g9IjQ4IiBjeT0iMzciIHJ4PSIxMyIgcnk9IjciIHN0cm9rZS13aWR0aD0iMiIvPgogICAgPHBhdGggZD0iTTQ4IDZ2MTRNNDggNTR2MTJNMyAzN2gxNG02MiAwaDE0IiBzdHJva2Utd2lkdGg9IjMiLz4KICA8L2c+CiAgPGVsbGlwc2UgY3g9IjQ4IiBjeT0iMzciIHJ4PSIzIiByeT0iMiIgZmlsbD0iI2Y3ZDQ4YiIvPgo8L3N2Zz4K'});
    scene.setProfile(record.profile,record.form);scene.setPhase('glaze');scene.setGlaze(record.glaze);scene.setPattern(record.pattern,getGlaze(record.glaze).color);scene.setSurface(record.surface);scene.setFinish(record.finish);scene.setPresentationRotation(.0);scene.setRpm(0);scene.resetView();scene.setVisible(shown&&!doc.hidden);loading=false;render();
   }catch{scene?.dispose();scene=null;failed=true;loading=false;render();}
  });
 }
 function setVisible(value){if(disposed)return;shown=!!value;scene?.setVisible(shown&&!doc.hidden&&!loading&&!failed&&!!record);if(!shown)drag=null;else if(record&&loading)queueRender();}
 function down(event){if(!scene||event.button!==0||event.isPrimary===false)return;event.preventDefault();canvas.focus({preventScroll:true});canvas.setPointerCapture(event.pointerId);drag={id:event.pointerId,x:event.clientX,y:event.clientY};}
 function move(event){if(!drag||drag.id!==event.pointerId)return;scene.orbitView(-(event.clientX-drag.x)*.006,(event.clientY-drag.y)*.004);drag.x=event.clientX;drag.y=event.clientY;}
 function up(event){if(!drag||drag.id!==event.pointerId)return;if(canvas.hasPointerCapture(drag.id))canvas.releasePointerCapture(drag.id);drag=null;}
 function key(event){if(!scene||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key))return;event.preventDefault();scene.orbitView(event.key==='ArrowLeft'?-.09:event.key==='ArrowRight'?.09:0,event.key==='ArrowUp'?.05:event.key==='ArrowDown'?-.05:0);}
 canvas.addEventListener('pointerdown',down);canvas.addEventListener('pointermove',move);canvas.addEventListener('pointerup',up);canvas.addEventListener('pointercancel',up);canvas.addEventListener('lostpointercapture',()=>{drag=null;});canvas.addEventListener('keydown',key);reset.addEventListener('click',()=>scene?.resetView());make.addEventListener('click',()=>onMakeYours?.());
 render();return {show,render,setVisible,dispose(){disposed=true;shown=false;record=null;scene?.dispose();scene=null;}};
}



/* 图片由用户主动分享。公开链接指向当前托管页面。 */
const shareWords={
 title:['分享这件作品','Share your piece'],
 download:['下载作品卡','Download card'],x:['打开 X ↗','Open X ↗'],xCopied:['打开 X 并粘贴 ↗','Open X & paste ↗'],native:['带图分享…','Share with image…'],copy:['复制作品图','Copy image'],copying:['正在复制…','Copying…'],
 instruction:['复制作品图，打开 X 后粘贴。文案已备好。','Copy the image, then paste it on X. Your caption is ready.'],
 downloadInstruction:['下载作品卡，在 X 附上图片。文案已备好。','Download the card and attach it on X. Your caption is ready.'],
 downloaded:['图片下载已开始；到 X 附上这张作品卡。','Image download started. Attach the card to your post on X.'],
 xReady:['文案已打开；请粘贴或附上作品图，再确认发布。','Your caption is ready. Paste or attach the image, then confirm your post.'],
 copied:['图片已复制。在 X 编辑框粘贴，再确认发布。','Image copied. Paste it into the X composer, then confirm your post.'],
 copyFailed:['未能复制图片；可下载作品卡，再到 X 附图。','Could not copy the image. Download the card and attach it on X.'],
 nativeHint:['把作品图交给系统分享，再选择接收应用。','Share the image through your device and choose an app.'],
 sharing:['正在打开分享…','Opening share…'],shared:['已交给系统分享，请在所选应用中确认。','Handed to your device. Confirm in the app you choose.'],
 unavailable:['图片暂不可用，请重新打开这件作品。','The card is unavailable. Please open this piece again.'],
 failed:['系统分享暂不可用；仍可下载作品卡并打开 X。','Device sharing is unavailable. You can still download the card and open X.'],
 view:['旋转查看作品 ↗','View your piece in 3D ↗'],
 link:['复制作品链接 ↗','Copy piece link ↗'],linkCopied:['作品链接已复制','Piece link copied'],linkHint:['在这里旋转查看，或复制作品链接。','Rotate your piece or share its link.'],linkFallback:['请选中下方链接并复制。','Select and copy the link below.'],linkLabel:['作品链接','Piece link']
};
const shareLang=lang=>lang==='en'?'en':'zh';


function buildShareCopy(record={},lang='zh'){
 const en=shareLang(lang)==='en';
 const source=en?'Made in Wheel & Clay.':'在轮间工坊创作。';
 const order=record?.order,score=typeof order?.score==='number'&&Number.isFinite(order.score)&&order.score>=0&&order.score<=100?Math.round(order.score):null;
 const mode=order?.play==='repair'?(en?'Rescue a Pot':'修坯委托'):order?.play==='study'?(en?'Open practice':'临摹练习'):order?.play==='turns'||(order&&!order.play)?(en?'Twenty turns':'20 圈订单'):order?.play==='burst'?(en?'One run only':'一跑定形'):null;
 const companion=getCompanion(record?.companionId);const muse=companion?(en?'Studio glaze: '+companion.glazeName[1]+'.':'工坊配色：'+companion.glazeName[0]+'。'):'';
 const result=mode&&score!==null?(en?`${mode} · ${score}% shape match.`:`${mode} · 轮廓吻合 ${score}%。`):'';
 return [en?'I made this in Wheel & Clay. The hamster sets the rhythm. I shape the clay.':'我在「轮间」做了一件陶器。仓鼠决定节奏，我来塑形。',muse,result,source].filter(Boolean).join('\n');
}
function buildXIntent(record={},lang='zh'){
 const url=new URL('https://x.com/intent/tweet');
 url.searchParams.set('text',buildShareCopy(record,lang));
 const link=buildPieceUrl(record,lang);
 if(link)url.searchParams.set('url',link);
 return url.toString();
}
function shareFileName(record={}){
 const score=record?.order?.score;
 return 'wheel-and-clay'+(typeof score==='number'&&Number.isFinite(score)&&score>=0&&score<=100?'-'+Math.round(score):'')+'.png';
}

/* 作品卡已由画布生成。同步解码本地 PNG，点击分享时保留浏览器用户激活。 */
function pngBytes(dataUrl){
 if(typeof dataUrl!=='string'||dataUrl.length>28*1024*1024||!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(dataUrl))throw new TypeError('A local PNG card is required');
 const binary=atob(dataUrl.slice(dataUrl.indexOf(',')+1)),bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));
 const signature=[137,80,78,71,13,10,26,10];
 if(bytes.length<32||signature.some((value,index)=>bytes[index]!==value))throw new TypeError('Invalid PNG card');
 return bytes;
}

/* 只写用户当前选中的本地 PNG；在点击的同步调用段内启动剪贴板写入。 */
async function copyPngToClipboard(dataUrl,{clipboard=globalThis.navigator?.clipboard,ClipboardItemCtor=globalThis.ClipboardItem}={}){
 const bytes=pngBytes(dataUrl);
 if(typeof clipboard?.write!=='function'||typeof ClipboardItemCtor!=='function'||(typeof ClipboardItemCtor.supports==='function'&&!ClipboardItemCtor.supports('image/png')))throw new Error('PNG clipboard is unavailable');
 const item=new ClipboardItemCtor({'image/png':new Blob([bytes],{type:'image/png'})});
 await clipboard.write([item]);
}

function createShareControls({root,lang=()=> 'zh',notify=()=>{},onView=()=>{}}={}){
 if(!root)throw new TypeError('Share controls need a root element');
 const label=key=>shareWords[key][shareLang(typeof lang==='function'?lang():lang)==='en'?1:0];
 const language=()=>shareLang(typeof lang==='function'?lang():lang);
 const doc=root.ownerDocument,view=doc.defaultView||globalThis,nav=view.navigator||navigator,dialog=root.closest('dialog');
 let piece=null,file=null,objectUrl=null,busy='',nativeSupported=false,copySupported=false,copied=false,status='',disposed=false,revision=0;
 const heading=doc.createElement('h3'),actions=doc.createElement('div'),download=doc.createElement('a'),x=doc.createElement('a'),native=doc.createElement('button'),copy=doc.createElement('button'),instruction=doc.createElement('p'),feedback=doc.createElement('p');
 heading.className='share-title';actions.className='share-actions';download.className='share-download';x.className='share-x';native.className='share-native';copy.className='share-copy';instruction.className='share-instruction';feedback.className='share-feedback';
 const viewPiece=doc.createElement('button'),link=doc.createElement('button'),linkRow=doc.createElement('div'),linkHint=doc.createElement('p'),fallback=doc.createElement('input');viewPiece.type=link.type='button';viewPiece.className='share-piece-link';link.className='share-copy';linkRow.className='share-link-row';linkHint.className='share-link-hint';fallback.className='share-link-fallback';fallback.type='text';fallback.readOnly=true;fallback.hidden=true;linkRow.append(viewPiece,linkHint,fallback);
 x.target='_blank';x.rel='noopener noreferrer';native.type=copy.type='button';feedback.setAttribute('role','status');feedback.setAttribute('aria-live','polite');
 root.classList.add('share-tools');root.replaceChildren(heading,linkRow,actions,instruction,feedback);actions.append(native,copy,link,x,download);
 function updateStatus(key,announce=false){status=key;render();if(announce)notify(label(key));}
 function release(){if(objectUrl)URL.revokeObjectURL(objectUrl);objectUrl=null;file=null;nativeSupported=copySupported=false;}
 function render(){
  if(disposed)return;
  heading.textContent=label('title');viewPiece.textContent=label('view');viewPiece.disabled=!piece?.geometry||!!busy;link.textContent=label(busy==='link'?'copying':status==='linkCopied'?'linkCopied':'link');linkHint.textContent=label('linkHint');linkHint.hidden=!piece?.link;fallback.setAttribute('aria-label',label('linkLabel'));link.hidden=!piece?.link;link.disabled=!piece?.link||!!busy;link.setAttribute('aria-busy',String(busy==='link'));linkRow.hidden=!piece?.geometry;download.textContent=label('download');x.textContent=label(copied?'xCopied':'x');native.textContent=label(busy==='native'?'sharing':'native');copy.textContent=label(busy==='copy'?'copying':'copy');
  instruction.textContent=label(nativeSupported?'nativeHint':copySupported?'instruction':'downloadInstruction');feedback.textContent=status?label(status):'';feedback.hidden=!status;
  root.dataset.shareReady=String(!!file);root.dataset.nativeShare=String(nativeSupported);root.dataset.copyShare=String(copySupported);root.dataset.copied=String(copied);root.dataset.shareStatus=status;root.setAttribute('aria-label',label('title'));root.setAttribute('aria-busy',String(!!busy));
  for(const link of [download,x]){link.setAttribute('aria-disabled',String(!file||busy));link.tabIndex=file&&!busy?0:-1;}
  native.hidden=!nativeSupported;native.disabled=!!busy||!file;copy.hidden=!copySupported;copy.disabled=!!busy||!file;
  if(file){download.href=objectUrl;download.download=file.name;x.href=buildXIntent(piece.record,language());fallback.value=buildPieceUrl(piece.record,language())||'';}
  else{download.removeAttribute('href');x.removeAttribute('href');download.removeAttribute('download');}
 }
 function setPiece(next){
  revision++;release();piece=null;status='';busy='';copied=false;fallback.hidden=true;
  try{
   if(!next?.record)throw new TypeError('Missing piece');
   const geometry=cleanPieceRecord(next.record);
   const record={...geometry,companionId:getCompanion(next.record.companionId)?.id||null,hadSim:geometry?.hadSim??next.record.hadSim,order:next.record.order?{hadSim:next.record.order.hadSim,play:next.record.order.play,score:next.record.order.score}:null};
   file=new File([pngBytes(next.dataUrl)],shareFileName(record),{type:'image/png'});objectUrl=URL.createObjectURL(file);piece={record,dataUrl:next.dataUrl,geometry:!!geometry,link:buildPieceUrl(record,language())};
   try{nativeSupported=typeof nav.share==='function'&&typeof nav.canShare==='function'&&nav.canShare({files:[file]});}catch{nativeSupported=false;}
   try{copySupported=typeof nav.clipboard?.write==='function'&&typeof view.ClipboardItem==='function'&&(typeof view.ClipboardItem.supports!=='function'||view.ClipboardItem.supports('image/png'));}catch{copySupported=false;}
  }catch{release();status='unavailable';}
  render();return !!file;
 }
 function downloadClick(event){if(!file||busy){event.preventDefault();return;}updateStatus('downloaded');}
 function xClick(event){if(!file||busy){event.preventDefault();return;}updateStatus(copied?'copied':'xReady');}
 async function copyClick(){
  if(!file||busy||!copySupported)return;
  const current=revision;busy='copy';status='';render();
  try{await copyPngToClipboard(piece.dataUrl,{clipboard:nav.clipboard,ClipboardItemCtor:view.ClipboardItem});if(!disposed&&current===revision){copied=true;updateStatus('copied');}}
  catch{if(!disposed&&current===revision){copied=false;updateStatus('copyFailed');}}
  finally{if(current===revision){busy='';if(!disposed)render();}}
 }
 async function nativeClick(){
  if(!file||busy||!nativeSupported)return;
  const payload={files:[file],title:language()==='en'?'My Wheel & Clay piece':'我的轮间作品',text:buildShareCopy(piece.record,language())};
  const publicUrl=buildPieceUrl(piece.record,language());if(publicUrl)payload.url=publicUrl;
  const current=revision;busy='native';status='';render();
  try{await nav.share(payload);if(!disposed&&current===revision)updateStatus('shared');}
  catch(error){if(!disposed&&current===revision&&error?.name!=='AbortError')updateStatus('failed');}
  finally{if(current===revision){busy='';if(!disposed)render();}}
 }
 async function linkClick(){
  if(!piece?.link||busy)return;const current=revision;busy='link';status='';render();
  try{if(typeof nav.clipboard?.writeText!=='function')throw new Error('Clipboard unavailable');await nav.clipboard.writeText(buildPieceUrl(piece.record,language()));if(!disposed&&current===revision){fallback.hidden=true;updateStatus('linkCopied');}}
  catch{if(!disposed&&current===revision){fallback.hidden=false;updateStatus('linkFallback');fallback.focus();fallback.select();}}
  finally{if(current===revision){busy='';if(!disposed)render();}}
 }
 // 关闭作品卡后，旧的权限/系统分享结果不能写回下一次打开的卡片。
 function invalidatePending(){revision++;busy='';status='';copied=false;render();}
 const viewClick=()=>{if(piece?.geometry&&!busy)onView(piece.record);};
 viewPiece.addEventListener('click',viewClick);link.addEventListener('click',linkClick);download.addEventListener('click',downloadClick);x.addEventListener('click',xClick);native.addEventListener('click',nativeClick);copy.addEventListener('click',copyClick);dialog?.addEventListener('close',invalidatePending);
 render();
 return {setPiece,render,clear(){revision++;release();piece=null;status='';busy='';copied=false;render();},dispose(){disposed=true;revision++;release();viewPiece.removeEventListener('click',viewClick);link.removeEventListener('click',linkClick);download.removeEventListener('click',downloadClick);x.removeEventListener('click',xClick);native.removeEventListener('click',nativeClick);copy.removeEventListener('click',copyClick);dialog?.removeEventListener('close',invalidatePending);}};
}













const $=id=>document.getElementById(id),P=window.Pottery,params=new URLSearchParams(location.search);
const study=stories.find(item=>item.id===params.get('story'))
const read=(key,fallback)=>{try{return JSON.parse(localStorage.getItem(key))??fallback;}catch{return fallback;}},write=(key,value)=>{try{localStorage.setItem(key,JSON.stringify(value));return true;}catch{return false;}};

const motionQA=installMotionQA({enabled:params.get('qa')==='motion'});
const trackedStudio=(canvas,callbacks={})=>createStudio(canvas,{...callbacks,...motionQA.callbacks(canvas.id)});
let lang=(params.get('lang')||read('wheel-clay-lang-v2','zh'))==='en'?'en':'zh',mode='sim',pattern=0,sim='steady',phase='shape',form='vase',glaze='jade',surface='glossy',finish=.72,values=P.profile(),history=P.history(values),turns=0,dirty=false,hadSim=true,pieceId=Date.now(),createdAt=Date.now(),savedId=null;
let toastTimer=0,studio=null,orders=null,ready=false,saving=false,tickCount=0,soundReady=false,page='home';
let companions=null,companionId=getCompanion(read('wheel-clay-companion-v2','turquoise'))?.id||'turquoise';
glaze=getCompanion(companionId).glaze;
let home=null,share=null,pieceView=null,workspaceInView=false,modalOpen=false,galleryBusy=false,musicWanted=read('wheel-clay-music-enabled',true)!==false;
const studioActive=()=>!document.hidden&&!modalOpen&&((['studio','home'].includes(page)&&workspaceInView));

let collection=read('wheel-clay-collection',[]);if(!Array.isArray(collection))collection=[];collection=collection.filter(x=>x&&P.validProfile(x.profile)&&['vase','bowl','column'].includes(x.form)&&GLAZES.some(g=>g.id===x.glaze)&&Number.isFinite(x.id)&&typeof x.image==='string'&&x.image.startsWith('data:image/')).slice(-12);
const words={
brand:['Wheel & Clay','Wheel & Clay'],studio:['仓鼠陶艺工作室','A hamster-powered pottery studio'],collection:['我的藏品','Collection'],about:['作品说明','About'],eyebrow:['仓鼠陶艺工作室','HAMSTER-POWERED POTTERY'],headline:['仓鼠跑轮。\n你来拉坯。','A hamster runs.\nYour clay turns.'],instruction:['按住陶器，向内或向外轻推。\n陶土慢慢变化，松手即停。','Hold a gentle push or pull.\nRelease to stop shaping.'],powered:['动力师','Powered by'],motorLabel:['转盘动力','Wheel power'],rpmUnit:['转 / 分','RPM'],simLabel:['模拟跑轮状态','Simulated wheel states'],steady:['匀速','Steady'],sprint:['冲刺','Sprint'],rest:['停跑','Rest'],retry:['重试','Retry'],stageLabel:['互动陶艺转盘','Interactive pottery wheel'],realtime3d:['实时塑形','SCULPT IN REAL TIME'],canvasLabel:['可塑形的三维陶器','Editable 3D pottery'],canvasHelp:['塑形时按住陶器，向内或向外轻推，保持施力让陶土逐渐变化；松手立即停止。也可用精细塑形工具，或按上下方向键选择高度、左右方向键改变宽度。施釉时可拖动或用方向键旋转、俯仰视角。','Hold the pottery and gently push or pull. Keep holding to shape gradually; release to stop. Use Up and Down to select a height, Left and Right to change its width. In the glazing step, drag or use the arrow keys to orbit and tilt.'],loading:['工作室正在开灯','Opening the studio'],webglTitle:['工作室需要图形加速','This studio needs graphics acceleration'],webglBody:['请使用支持 WebGL 的浏览器，并开启硬件加速后重试。','Please use a WebGL-compatible browser with hardware acceleration enabled.'],resetView:['复位视角','Reset view'],toolLabel:['陶艺工具','Pottery tools'],shape:['拉坯','Shape'],glaze:['施釉','Glaze'],startShape:['选择起形','Starting form'],clay:['湿陶土','WET CLAY'],vase:['圆腹','Vase'],column:['直筒','Column'],bowl:['敞口','Bowl'],brush:['指腹宽度','Touch width'],small:['细','Fine'],medium:['中','Medium'],large:['宽','Wide'],undo:['撤销','Undo'],redo:['重做','Redo'],precise:['精细塑形','Precision tools'],height:['塑形高度','Shaping height'],narrow:['− 收窄','− Narrow'],widen:['＋ 拉宽','+ Widen'],next:['为它上一层釉','Bring it to life with glaze'],glazes:['釉色','Glaze colour'],jade:['松石青','Celadon'],ivory:['月白','Ivory'],cobalt:['钴蓝','Cobalt'],iron:['铁锈红','Iron'],jadeDescription:['深青釉色，细密窑斑。\n光沿着你留下的旋纹流动。','Deep green, with subtle variation.\nLight follows every mark you leave.'],ivoryDescription:['柔和月白，温润如玉。\n让轮廓与细节自己说话。','A warm, quiet ivory.\nLet the silhouette do the talking.'],cobaltDescription:['一抹深蓝，凝住夜色。\n转动之间，浮现清亮的光。','An inky, midnight blue.\nA bright reflection as it turns.'],ironDescription:['氧化铁的暖意，\n像暮色落在刚出窑的陶器上。','Earthy, iron-rich warmth.\nLike the last light from a kiln.'],finish:['釉面光泽','Glaze lustre'],orbitHint:['拖动器物，转一圈看看。','Drag to see it from every angle.'],turnNote:['转，共同留下的痕迹','turns made together'],save:['完成并收藏','Finish & collect'],new:['开始下一件','Make another'],footer:['一只仓鼠。一个转盘。没有两件一样的作品。','One hamster. One wheel. Never quite the same twice.'],soundOff:['声音关闭','Sound off'],soundOn:['声音开启','Sound on'],local:['作品只保存在你的设备','Made here. Saved on your device.'],close:['关闭','Close'],aboutTitle:['手艺属于你，\n节奏属于它。','Your craft.\nHis rhythm.'],collectionTitle:['一些脚步，\n被留下来了。','Little steps.\nLasting things.'],storage:['藏品保存在当前浏览器中，最多保留 12 件。藏品只在当前浏览器可见，清除浏览器数据会清空藏品。','Up to 12 pieces are saved in this browser. They are only available in this browser. Clearing browser data removes them.'],savedTitle:['你的作品','Your piece'],viewCollection:['查看藏品','View collection'],back:['继续创作','Back to the studio'],newTitle:['留住这一次，\n再开始下一次。','Keep this moment.\nMake the next.'],newBody:['当前陶坯还没有收藏。你可以先收藏，也可以直接开始新作品。','This piece has unsaved changes. Keep it first, or start a fresh piece.'],saveFirst:['先收藏','Keep this piece'],discard:['直接开始','Start fresh'],steadyStatus:['匀速跑动','Steady pace'],sprintStatus:['冲刺中','Sprinting'],restStatus:['跑轮静止','Stationary'],runningStatus:['跑轮运动中','Wheel moving'],shapeHint:['按住轻推，慢慢拉坯 · 松手即停','Hold a gentle pull to shape · release to stop'],restHint:['跑轮停了，转盘正在慢慢停下','The hamster wheel stopped. The clay is slowing'],stoppedHint:['转盘已停 · 可以先挑一层釉','Wheel at rest · choose a glaze meanwhile'],glazeHint:['拖动旋转视角，看看光的变化','Drag to orbit. Follow the light'],blocked:['转盘没有动力，请选择匀速或冲刺','No wheel power. Select Steady or Sprint.'],empty:['第一件作品，正在等你的双手。','Your first piece is waiting to happen.'],saved:['已收藏在这台设备，可在“我的藏品”中再次查看。','Saved on this device. Find it again in your collection.'],saveFailed:['设备存储不可用，作品未收藏。当前陶器仍在工作台上。','Device storage is unavailable. This piece was not saved; it is still on the wheel.'],saveError:['图片暂时未能生成，作品仍在工作台上。','The image could not be created. Your piece is still on the wheel.'],saving:['正在制作作品卡…','Making your keepsake…'],piece:['作品','PIECE'],simMade:['模拟共创','MADE IN SIMULATION'],sourceUnrecorded:['来源未记录','SOURCE NOT RECORDED'],glazeLead:['挑选釉色与工艺。\n拖动陶器，旋转查看。','Choose a glaze and a finish.\nDrag the pot to look around.'],sculpted:['亲手塑形','HAND-SHAPED'],fresh:['新的陶坯已就位','Fresh clay is on the wheel'],selected:['起形已更换，可撤销','Form changed. Undo is available.'],soundError:['声音暂时无法开启','Sound is unavailable'],cardLine:['轮间 · 一人一鼠，共同创作','Wheel & Clay · Made together'],coauthor:['你 × 仓鼠','You × the hamster'],cardFoot:['轮间 · 仓鼠陶艺工作室','Wheel & Clay · A small collaboration'],cardSource:['来源','SOURCE'],cardTime:['时间 · UTC+8','TIME · UTC+8'],cardGlaze:['釉色','GLAZE'],browse:['查看作品','View piece'],savedAgain:['已更新这件作品','This piece has been updated'],rpmMissing:['转速缺失','RPM unavailable']};
Object.assign(words,{
 companionLabel:['工坊釉色','STUDIO GLAZE'],changeCompanion:['更换配色 ↗','Change palette ↗'],
 musicOff:['开启音乐','Play music'],musicOn:['音乐播放中','Music on'],musicPause:['暂停音乐','Pause music'],musicLoading:['准备音乐…','Preparing…'],musicPlaying:['播放中','Playing'],musicPaused:['已暂停','Paused'],musicMuted:['已静音','Muted'],soundSettings:['音乐设置','Music settings'],originalSound:['原创音景','ORIGINAL SOUNDSCAPE'],trackTitle:['木与光','Wood & Light'],volume:['音量','Volume'],wheelSound:['转盘声','Wheel sounds'],
 navigation:['页面导航','Pages'],navStudio:['工作台','Studio'],navOrders:['挑战工坊','Challenges'],collection:['藏品','Collection'],collectionKicker:['本机收藏','ON THIS DEVICE'],collectionTitle:['我的陶器','Your pottery.'],resumePiece:['返回当前作品 ↗','Back to your piece ↗'],empty:['还没有收藏的陶器。','No pottery saved yet.'],goCreate:['去做第一件 ↗','Make your first piece ↗'],storage:['最多保存 12 件。清除浏览器数据会移除藏品。','Up to 12 pieces. Clearing browser data removes your collection.'],
 lead:['按住陶器，向内或向外轻推。\n保持片刻，松手即停。','Hold the clay and gently push or pull.\nRelease to stop shaping.'],eyebrow:['仓鼠陶艺工作室','HAMSTER-POWERED POTTERY'],next:['完成拉坯 ↗','Finish shaping ↗'],save:['收藏作品','Keep this piece'],new:['换一块陶土','Start a fresh piece'],back:['返回工作台','Back to the studio'],newTitle:['换一块陶土？','Start with fresh clay?'],newBody:['当前作品尚未收藏。','Your current piece is not saved yet.'],collectionTitle:['我的陶器','Your pottery.'],
 partner:['跑轮动力','WHEEL POWER'],inputSpeed:['仓鼠轮速','Hamster speed'],stageSim:['模拟练习','SIMULATION'],
 effectSteady:['跑轮正在转动','The hamster wheel is turning'],effectSprint:['跑轮正在冲刺','The wheel is moving quickly'],effectCoast:['跑轮已停，陶轮正在减速','The wheel stopped. The clay is coasting.'],effectStill:['跑轮已停','Hamster wheel at rest'],effectUnavailable:['无法启动转盘','The wheel cannot start'],
 simBadge:['模拟跑轮','Local wheel'],
 shapeHint:['按住轻推 · 松手即停','Hold a gentle pull · release to stop'],restHint:['正在减速','The wheel is slowing'],stoppedHint:['转盘已停 · 请选择匀速或冲刺','At rest · choose Steady or Sprint'],unknownHint:['等待有效信号','Waiting for a valid signal'],glazeHint:['拖动陶器，旋转查看','Drag the pottery to orbit'],about:['操作帮助','Help'],aboutTitle:['三步，完成一件陶器。','Three steps to your piece.'],helpShape:['按住陶器向内或向外轻推，保持施力，松手即停。也可以展开精细塑形，用按钮调整。','Hold and gently push or pull the clay; release to stop. Precision tools also let you adjust the shape with buttons.'],helpGlaze:['完成拉坯后挑选釉色、调整光泽，拖动陶器查看其他角度。','Choose a glaze and adjust its lustre. Drag the pottery to view it from other angles.'],helpSave:['点击收藏作品，之后可在藏品页重新查看。','Keep your piece, then find it again in Collection.'],
});



Object.assign(words,{
 soundLibrary:['工坊唱片架','STUDIO RECORDS'],partnerRunning:['它在跑，你来捏。','He runs. You shape.'],partnerIdle:['它停工，你挑釉。','He rests. You choose the glaze.'],partnerUnknown:['信号未知，先等一等。','Signal unknown. Take a moment.'],partnerSim:['模拟搭档 · 随时开工','SIM partner · always ready'],hamsterWheel:['仓鼠跑轮','Hamster wheel'],partnerCredit:['仓鼠 × 你','Hamster × you'],beatUnit:['拍 / 分','BPM'],trackMood:['柔钢琴 · 木质泛音','Soft piano · wooden overtones'],
 musicOn:['正在播放','Playing'],musicOff:['轻触播放','Tap to play'],musicMuted:['音量为零','Volume is zero'],


 turnNote:['陶轮圈 · 本件作品','pottery-wheel turns · this piece'],

 undoDone:['已撤销一步','One step undone'],redoDone:['已恢复一步','One step restored'],viewReset:['视角已复位','View reset'],
 galleryLoading:['正在打开作品…','Opening your piece…'],galleryError:['这件作品的图片未能打开，请重试。','This piece could not be opened. Please try again.'],
 saveFirst:['收藏并换新陶土','Keep & start fresh'],freshSaved:['作品已收藏，新的陶坯已就位。','Your piece is saved. Fresh clay is on the wheel.'],
 blockedUnknown:['转盘尚未准备好','Wheel not ready'],
 helpGlaze:['挑选釉色和表面工艺，拖动陶器查看；也可用方向键旋转和俯仰。','Choose a glaze and finish. Drag to look around, or use the arrow keys to orbit and tilt.'],

});
Object.assign(words,{
 inputSpeed:['仓鼠跑轮','Hamster wheel'],potterySpeed:['陶艺转盘','Pottery wheel'],gearedDrive:['减速传动','Geared drive'],
 helpConnection:['选择匀速或冲刺让陶轮转动。停跑后可以继续施釉，打开弹窗时挑战暂停。','Choose Steady or Sprint to turn the wheel. Glaze at rest. Challenges pause during dialogs.']
});












for(const item of GLAZES)words[item.id]=item.name;
for(const item of FINISHES)words['surface-'+item.id]=item.name;
words.surface=['表面工艺','Surface finish'];
Object.assign(words,{
 aboutTitle:['塑形、施釉、收藏。','Shape. Glaze. Keep.']
});
const t=k=>words[k]?.[lang==='zh'?0:1]||k,put=(id,text)=>{if($(id).textContent!==String(text))$(id).textContent=text;};
function setupPalette(){
 const swatches=document.querySelector('.swatches'),surfaces=$('surface-options');
 swatches.replaceChildren();surfaces.replaceChildren();
 for(const item of GLAZES){const b=document.createElement('button');b.dataset.glaze=item.id;b.dataset.label=item.id;b.style.setProperty('--swatch',item.color);b.setAttribute('aria-pressed',String(item.id===glaze));swatches.append(b);}
 for(const item of FINISHES){const b=document.createElement('button');b.dataset.surface=item.id;b.dataset.label='surface-'+item.id;b.setAttribute('aria-pressed',String(item.id===surface));const sample=document.createElement('span');sample.className='surface-sample '+item.id;sample.setAttribute('aria-hidden','true');const name=document.createElement('span');name.dataset.i18n='surface-'+item.id;b.append(sample,name);surfaces.append(b);}
}
setupPalette();
function syncPreference(key,value){if(location.protocol==='file:')return;const url=new URL(location.href);url.searchParams.set(key,value);window.history.replaceState(null,'',url.pathname+url.search+url.hash);}
const time=(date)=>new Intl.DateTimeFormat(lang==='zh'?'zh-CN':'en-GB',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(date);
function toast(text){clearTimeout(toastTimer);put('toast',text);$('toast').hidden=false;toastTimer=setTimeout(()=>$('toast').hidden=true,3200);}

function snapshot(){return P.driveSignal({state:sim==='rest'?'idle':'running',rpm:P.simulatedWheelRpm(sim,Date.now())});}
const reducedMotion=window.matchMedia('(prefers-reduced-motion: reduce)');
let feedRpm=0,sensorRpm=0;
const studioPowerLink=createPowerLink({root:$('studio-power-link'),lang:()=>lang,inputId:'rpm',outputId:'pottery-rpm'});
function animatePartner(dt){studioPowerLink.tick(dt,studio?.rpm||0);}
function commit(){history.push(values,form);dirty=true;render();}
function sculpt(center,delta,brush,rpm){if(saving)return false;if(orders&&!orders.canSculpt)return false;const next=P.sculpt(values,center,delta,brush,rpm);if(!P.changed(values,next))return false;values=next;studio?.setProfile(values,form);dirty=true;orders?.markEdited();return true;}
try{studio=trackedStudio($('scene'),{prewarm:true,background:'#101114',sealUrl:'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzODQiIGhlaWdodD0iMjg4IiB2aWV3Qm94PSIwIDAgOTYgNzIiPgogIDxnIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2Y3ZDQ4YiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIj4KICAgIDxlbGxpcHNlIGN4PSI0OCIgY3k9IjM3IiByeD0iMzgiIHJ5PSIyNCIgc3Ryb2tlLXdpZHRoPSIzIi8+CiAgICA8ZWxsaXBzZSBjeD0iNDgiIGN5PSIzNyIgcng9IjI2IiByeT0iMTUiIHN0cm9rZS13aWR0aD0iMiIvPgogICAgPGVsbGlwc2UgY3g9IjQ4IiBjeT0iMzciIHJ4PSIxMyIgcnk9IjciIHN0cm9rZS13aWR0aD0iMiIvPgogICAgPHBhdGggZD0iTTQ4IDZ2MTRNNDggNTR2MTJNMyAzN2gxNG02MiAwaDE0IiBzdHJva2Utd2lkdGg9IjMiLz4KICA8L2c+CiAgPGVsbGlwc2UgY3g9IjQ4IiBjeT0iMzciIHJ4PSIzIiByeT0iMiIgZmlsbD0iI2Y3ZDQ4YiIvPgo8L3N2Zz4K',onReady(){ready=true;$('loading').hidden=true;},onBlocked(){toast(t(snapshot().state==='unknown'?'blockedUnknown':'blocked'));},canSculpt:()=>snapshot().state!=='unknown'&&(!orders||orders.canSculpt),onStrokeStart(){},onSculpt:sculpt,onStrokeEnd:commit,onTick(rpm,dt){if(studioActive()){if(snapshot().state!=='unknown')turns+=rpm*dt/60;tickCount++;animatePartner(dt);orders?.tick(rpm,dt);}if(soundReady)sound.update(studioActive()&&snapshot().state!=='unknown'&&phase==='shape'?rpm:0);}});}catch(error){console.error('Studio initialization failed',error);$('loading').hidden=true;$('webgl-error').hidden=false;document.querySelectorAll('.tools button').forEach(b=>b.disabled=true);}
studio?.setGlaze(glaze);
// 首次进入创作的手势可启动音乐；手动静音会保留，离开浏览器淡出关闭。
let tracksReady=false;
const sound=createSoundscape({onChange:state=>{document.querySelector('.audio-control').dataset.audioState=state.error?'error':state.starting?'loading':state.on?'playing':'paused';render();}});
soundReady=true;
sound.setVolume(Number(read('wheel-clay-volume',36))/100);
sound.setWheelEnabled(read('wheel-clay-wheel-sound',true)!==false);
sound.setTrack(read('wheel-clay-track',TRACKS[0].id));
const trackButtons=TRACKS.map((track,index)=>{const button=document.createElement('button');button.type='button';button.className='sound-track';button.dataset.track=track.id;const number=document.createElement('span'),copy=document.createElement('span'),name=document.createElement('strong'),mood=document.createElement('small'),indicator=document.createElement('span');number.className='track-number';number.textContent=String(index+1).padStart(2,'0');name.className='track-name';mood.className='track-mood';copy.append(name,mood);indicator.className='track-indicator';indicator.setAttribute('aria-hidden','true');button.append(number,copy,indicator);button.addEventListener('click',async()=>{if(sound.trackId===track.id&&!sound.preparingTrackId)return;await sound.setTrackAsync(track.id);write('wheel-clay-track',sound.trackId);render();});$('sound-tracks').append(button);return {button,name,mood,track};});
tracksReady=true;
function renderTracks(){const current=TRACKS.find(track=>track.id===sound.trackId)||TRACKS[0],index=lang==='zh'?0:1;put('sound-title',current.title[index]);put('sound-current-title',current.title[index]);put('sound-bpm',current.bpm);put('sound-mood',sound.preparingTrackId?(lang==='zh'?'正在准备曲目…':'Preparing your track…'):current.mood[index]);$('sound-tracks').setAttribute('aria-busy',String(!!sound.preparingTrackId));for(const item of trackButtons){if(item.name.textContent!==item.track.title[index])item.name.textContent=item.track.title[index];if(item.mood.textContent!==item.track.mood[index])item.mood.textContent=item.track.mood[index];item.button.setAttribute('aria-pressed',String(item.track.id===current.id));item.button.dataset.preparing=String(item.track.id===sound.preparingTrackId);item.button.setAttribute('aria-label',(lang==='zh'?'选择曲目：':'Select track: ')+item.track.title[index]);}}
async function enterMusic(){
 if(!musicWanted||sound.on||sound.starting||document.hidden)return;
 try{await sound.start();}catch{render();}
}
function syncSceneVisibility(){studio?.setVisible(studioActive());home?.setVisible(page==='home'&&!document.hidden&&!modalOpen);pieceView?.setVisible(page==='piece'&&!document.hidden&&!modalOpen);if(!studioActive())sound.update(0);}
function scrollToSection(id){
 const el=$(id);if(!el)return;
 el.scrollIntoView({behavior:reducedMotion.matches?'instant':'smooth',block:'start'});
 el.querySelector('h1,h2')?.focus({preventScroll:true});
}

function enterFromHome(){


 scrollToSection('co-create');
}
function chooseCompanion(item){
 if(saving)return;
 companionId=item.id;glaze=item.glaze;dirty=true;
 write('wheel-clay-companion-v2',companionId);applyPattern(0);studio?.setGlaze(glaze);render();
}
function startFromCompanion(){enterMusic();scrollToSection('studio');}
function editCompanion(){
 if(page!=='home')navigate('home');
 scrollToSection('co-create');
}
function syncNavigation(){document.querySelectorAll('[data-page]').forEach(el=>{if(el.dataset.page===page||(page==='home'&&workspaceInView&&el.dataset.page==='studio'))el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');});}

function closeSoundSettings(){ $('sound-panel').hidden=true;$('sound-settings').setAttribute('aria-expanded','false'); }




























function setPhase(next){if(saving&&next!=='glaze')return;if(next===phase)return;phase=next;studio?.setPhase(next);render();}
function updateHistory(){form=history.form;studio?.setProfile(values,form);dirty=true;render();}
function chooseForm(next){if(saving)return;if(next===form)return;form=next;values=P.profile(next);history.push(values,form);studio?.setProfile(values,form);dirty=true;render();toast(t('selected'));}
function reset(){if(saving)return;values=P.profile();form='vase';phase='shape';turns=0;dirty=false;choices=[];idea.value="";hadSim=mode==='sim';pieceId=Date.now();createdAt=Date.now();savedId=null;applyPattern(0);history=P.history(values);studio?.setProfile(values,form);studio?.setPhase(phase);studio?.resetView();render();toast(t('fresh'));}
function newPiece(){if(dirty)$('new-dialog').showModal();else reset();}
function render(telemetryOnly=false){
 if(telemetryOnly&&page==='home'&&!workspaceInView){const s=snapshot();home?.setSignal({...s,mode,sim});return;}
 document.querySelector('.tools').inert=saving;$('scene').inert=saving;$('co-create').inert=saving;const partner=getCompanion(companionId);companions?.render();home?.setPalette?.(glaze);if(partner){if($('piece-companion-img').getAttribute('src')!==partner.imageSrc)$('piece-companion-img').src=partner.imageSrc;$('piece-companion-img').alt='';put('piece-companion-name',partner.glazeName[lang==='zh'?0:1]);}
 const s=snapshot(),unknown=s.state==='unknown';studioPowerLink.render({...s,mode},studio?.rpm||0);home?.setSignal({...s,mode,sim});if(tracksReady)renderTracks();document.querySelector('.audio-control').dataset.audioContext=sound.contextState;document.querySelector('.audio-control').dataset.muted=String(sound.volume===0);document.querySelector('.audio-control').dataset.audioLevel=sound.level.toFixed(6);document.body.dataset.phase=phase;document.body.dataset.rest=String(s.state==='idle');document.querySelector('.motor-card').dataset.unknown=String(unknown);document.querySelector('.motor-card').dataset.mode=mode;
 feedRpm=s.potteryRpm;studio?.setRpm(feedRpm);
 const motorCard=document.querySelector('.motor-card')
 motorCard.dataset.sensorRpm=String(s.rpm)
 motorCard.dataset.potteryTargetRpm=String(feedRpm)
 motorCard.dataset.potteryRpm=String(studio?.rpm||0)
 $('partner-credit').dataset.state='sim'
 put('partner-remark',t(s.state==='running'?'partnerRunning':'partnerIdle'))
 put('stage-source',t('stageSim'))
 put('power-effect',t(!studio?'effectUnavailable':!feedRpm?(studio.rpm>=.5?'effectCoast':'effectStill'):sim==='sprint'?'effectSprint':'effectSteady'))
 put('source-badge',t('simBadge'))

 document.querySelectorAll('[data-sim]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.sim===sim)));document.querySelectorAll('button[data-phase]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.phase===phase)));document.querySelectorAll('[data-form]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.form===form)));document.querySelectorAll('[data-glaze]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.glaze===glaze)));
 $('shape-tools').hidden=phase!=='shape';$('glaze-tools').hidden=phase!=='glaze';$('undo').disabled=!history.canUndo||(orders&&!orders.canSculpt);$('redo').disabled=!history.canRedo||(orders&&!orders.canSculpt);document.querySelectorAll('[data-form]').forEach(b=>b.disabled=!ready||!!orders?.active);document.querySelector('button[data-phase=glaze]').disabled=!ready||!!orders?.running;document.querySelector('button[data-phase=shape]').disabled=!ready||(orders&&!orders.canSculpt);
 put('stage-hint',t(phase==='glaze'?'glazeHint':unknown?'unknownHint':s.rpm===0?(studio?.rpm>.5?'restHint':'stoppedHint'):'shapeHint'));put('piece-number',`${t('piece')} ${String((collection.findIndex(v=>v.id===pieceId)+1)||collection.length+1).padStart(3,'0')}`);put('collection-count',collection.length);put('brush-value',t(+$('brush').value<10?'small':+$('brush').value>17?'large':'medium'));put('finish-value',Math.round(finish*100)+'%');put('glaze-name',t(glaze));document.querySelectorAll('[data-surface]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.surface===surface)));$('surface-options').style.setProperty('--glaze',GLAZES.find(g=>g.id===glaze).color);$('surface-options').style.setProperty('--accent',GLAZES.find(g=>g.id===glaze).accent);put('sound-label',t(sound.starting?'musicLoading':sound.on?(sound.volume===0?'musicMuted':'musicOn'):'musicOff'));$('sound').disabled=sound.starting;put('sound-state',t(sound.starting?'musicLoading':sound.on?sound.volume===0?'musicMuted':'musicPlaying':'musicPaused'));$('sound-volume').value=Math.round(sound.volume*100);$('sound-volume').style.setProperty('--range-fill',Math.round(sound.volume*100)+'%');put('height-value',$('height').value+'%');put('sound-volume-value',Math.round(sound.volume*100)+'%');$('wheel-sound').checked=sound.wheelEnabled;$('sound').setAttribute('aria-pressed',String(sound.on));$('sound').setAttribute('aria-label',(sound.on&&sound.volume===0?t('musicMuted')+' · ':'')+t(sound.on?'musicPause':'musicOff'));$('sound').title=$('sound').getAttribute('aria-label');

 $('save').disabled=!ready||saving;$('save').setAttribute('aria-busy',String(saving));put('save',t(saving?'saving':phase==='shape'?'next':'save'));document.querySelectorAll('#co-create button').forEach(b=>b.disabled=saving);['narrow','widen'].forEach(id=>$(id).disabled=saving||!ready||unknown||(studio?.rpm||0)<.5||(orders&&!orders.canSculpt));orders?.render();
}
function translate(){clearTimeout(toastTimer);$('toast').hidden=true;document.documentElement.lang=lang==='zh'?'zh-CN':'en';document.title=t('brand')+' · '+t('studio');document.querySelector('meta[name=description]').content=t('studio');document.querySelectorAll('[data-i18n]').forEach(e=>e.textContent=t(e.dataset.i18n));document.querySelectorAll('[data-label]').forEach(e=>{e.setAttribute('aria-label',t(e.dataset.label));if(e.tagName==='BUTTON')e.title=t(e.dataset.label);});document.querySelector('.brand').setAttribute('aria-label',t('brand'));document.querySelector('.brand').href='./?lang='+lang;$('language').setAttribute('aria-label',lang==='zh'?'界面语言':'Language');$('language').value=lang;home?.render();companions?.render();share?.render();pieceView?.render();render();if(page==='collection')renderGallery();}
async function card(record){
 return drawCompanionCard(record,{lang,glazeName:t(record.glaze),surfaceName:t('surface-'+(record.surface||'glossy')),orderCaption:record.order?orders.caption(record.order):'',timeLabel:time(record.id)+' · UTC+8'});
}
function freezeCurrentPiece(){return {id:pieceId,createdAt,profile:values.slice(),form,glaze,surface,finish,turns,hadSim,pattern,companionId,order:orders?.result?{...orders.result}:null};}
async function collectPiece(frozen,image){
 const thumbnailCanvas=document.createElement('canvas'),photo=new Image();photo.src=image;await photo.decode();thumbnailCanvas.width=photo.width;thumbnailCanvas.height=photo.height;thumbnailCanvas.getContext('2d').drawImage(photo,0,0);
 const record={...frozen,image:thumbnailCanvas.toDataURL('image/webp',.86)};
 const index=collection.findIndex(v=>v.id===record.id),updated=collection.slice();if(index===-1)updated.push(record);else updated[index]=record;const next=updated.slice(-12),stored=write('wheel-clay-collection',next);if(stored){collection=next;if(record.id===pieceId){dirty=false;savedId=pieceId;}}
 const full=await card({...record,image});$('saved-image').src=full;share?.setPiece({dataUrl:full,record,caption:record.order?orders.caption(record.order):''});$('saved-image').alt=t('coauthor')+' · '+t(record.glaze);put('save-status',t(stored?'saved':'saveFailed'));$('saved-dialog').showModal();render();return stored;
}
async function save(){if(!studio||saving)return false;saving=true;setPhase('glaze');render();try{
 const frozen=freezeCurrentPiece();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
 return await collectPiece(frozen,studio.capture(1200,1100));
 }catch(error){console.error('Keepsake creation failed',error);toast(t('saveError'));return false;}finally{saving=false;render();}}
function renderGallery(){const root=$('gallery');root.replaceChildren();if(!collection.length){const empty=document.createElement('div');empty.className='gallery-empty';const p=document.createElement('p');p.textContent=t('empty');const action=document.createElement('button');action.className='primary-button';action.textContent=t('goCreate');action.addEventListener('click',()=>navigate('studio'));empty.append(p,action);root.append(empty);return;}const grid=document.createElement('div');grid.className='gallery-grid';for(const record of collection.slice().reverse()){const button=document.createElement('button');button.className='gallery-card';button.setAttribute('aria-label',t('browse')+' '+time(record.id));const image=document.createElement('img');image.src=record.image;image.alt=t(record.glaze);const title=document.createElement('strong');title.textContent=t(record.glaze)+(orders.name(record.order)?' · '+orders.name(record.order):'');const line=document.createElement('span');line.textContent=t('surface-'+(record.surface||'glossy'))+' · '+t(record.hadSim===true||record.order?.hadSim===true?'simMade':'sourceUnrecorded');const stamp=document.createElement('span');stamp.textContent=time(record.id);button.append(image,title,line);const companion=getCompanion(record.companionId);if(companion){const credit=document.createElement('span');credit.textContent=(lang==='zh'?'工坊配色 · ':'Studio palette · ')+companion.glazeName[lang==='zh'?0:1];button.append(credit);}if(record.order){const result=document.createElement('span');result.textContent=orders.caption(record.order,false);button.append(result);}button.append(stamp);button.addEventListener('click',async()=>{
 if(galleryBusy)return;galleryBusy=true;button.disabled=true;button.setAttribute('aria-busy','true');toast(t('galleryLoading'));
 try{const full=await card(record);if(page!=='collection')return;$('saved-image').src=full;share?.setPiece({dataUrl:full,record});$('saved-image').alt=title.textContent+(record.order?' · '+orders.caption(record.order,false):'');put('save-status',t('saved'));$('toast').hidden=true;$('saved-dialog').showModal();}
 catch{toast(t('galleryError'));}
 finally{galleryBusy=false;button.disabled=false;button.removeAttribute('aria-busy');}
 });grid.append(button);}root.append(grid);}
function nudge(direction){if(!studio||studio.rpm<.5||snapshot().state==='unknown'||(orders&&!orders.canSculpt)){toast(t(snapshot().state==='unknown'?'blockedUnknown':'blocked'));return;}const height=+$('height').value/100;const edited=sculpt(height,direction*.008,+$('brush').value/100,studio.rpm);studio.setGuide(height);if(edited)commit();}

$('reload').addEventListener('click',()=>location.reload());
document.querySelectorAll('[data-sim]').forEach(b=>b.addEventListener('click',()=>{sim=b.dataset.sim;render();}));document.querySelectorAll('button[data-phase]').forEach(b=>b.addEventListener('click',()=>setPhase(b.dataset.phase)));document.querySelectorAll('[data-form]').forEach(b=>b.addEventListener('click',()=>chooseForm(b.dataset.form)));document.querySelectorAll('[data-glaze]').forEach(b=>b.addEventListener('click',()=>{if(saving)return;applyPattern(0);glaze=b.dataset.glaze;dirty=true;studio?.setGlaze(glaze);render();}));

document.querySelectorAll('[data-surface]').forEach(b=>b.addEventListener('click',()=>{if(saving||surface===b.dataset.surface)return;surface=b.dataset.surface;dirty=true;studio?.setSurface(surface);render();}));
$('brush').addEventListener('input',()=>{studio?.setBrush(+$('brush').value/100);render();});$('finish').addEventListener('input',()=>{if(saving)return;finish=+$('finish').value/100;dirty=true;studio?.setFinish(finish);render();});$('height').addEventListener('input',()=>{studio?.setGuide(+$('height').value/100);put('height-value',$('height').value+'%');});$('narrow').addEventListener('click',()=>nudge(-1));$('widen').addEventListener('click',()=>nudge(1));
$('undo').addEventListener('click',()=>{if(saving)return;values=history.undo();updateHistory();toast(t('undoDone'));});$('redo').addEventListener('click',()=>{if(saving)return;values=history.redo();updateHistory();toast(t('redoDone'));});$('reset-view').addEventListener('click',()=>{studio?.resetView();toast(t('viewReset'));});$('new').addEventListener('click',newPiece);$('discard').addEventListener('click',()=>{$('new-dialog').close();reset();});$('save-first').addEventListener('click',async()=>{$('new-dialog').close();if(await save()){reset();put('save-status',t('freshSaved'));}});$('save').addEventListener('click',()=>orders?.running?orders.finish():phase==='shape'?setPhase('glaze'):save());
function navigate(next,{push=true}={}){
 const sharedRoute=typeof next==='string'&&next.startsWith('piece=');
 page=sharedRoute?'piece':['home','studio','orders','collection'].includes(next)?next:'home';

 document.body.dataset.page=page;
 if(page==='studio'&&push)enterMusic();
 document.querySelectorAll('[data-view]').forEach(el=>el.hidden=el.dataset.view!==page&&!(page==='home'&&el.dataset.view==='studio')&&!(['home','studio'].includes(page)&&el.dataset.view==='companions'));
 syncNavigation();
 if(sharedRoute){pieceView?.setVisible(true);pieceView?.show('#'+next);}
 syncSceneVisibility();if(!studioActive())sound.update(0);closeSoundSettings();
 if(page==='collection')renderGallery();
 const route=sharedRoute?next:page;
 if(push&&location.hash!=='#'+route)window.history.pushState(null,'','#'+route);
 render();if(page==='studio')$('studio').scrollIntoView({behavior:'instant',block:'start'});else window.scrollTo({top:0,behavior:'instant'});document.querySelector(`[data-view="${page}"] h1`)?.focus({preventScroll:true});
}
document.querySelectorAll('[data-page]').forEach(el=>el.addEventListener('click',()=>{if(el.dataset.page==='studio')enterMusic();navigate(el.dataset.page);}));
$('resume-order').addEventListener('click',()=>navigate('studio'));$('gallery-work').addEventListener('click',()=>navigate('studio'));
window.addEventListener('popstate',()=>navigate(location.hash.slice(1),{push:false}));
$('about').addEventListener('click',()=>$('about-dialog').showModal());document.querySelectorAll('[data-close]').forEach(b=>b.addEventListener('click',()=>$(b.dataset.close).close()));
$('back-work').addEventListener('click',()=>{$('saved-dialog').close();navigate('studio');});
$('open-collection').addEventListener('click',()=>{$('saved-dialog').close();navigate('collection');});
$('language').addEventListener('change',e=>{lang=e.target.value;write('wheel-clay-lang-v2',lang);syncPreference('lang',lang);translate();});
$('scene').addEventListener('keydown',e=>{if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();if(phase==='glaze'){studio?.orbitView(e.key==='ArrowLeft'?-.09:e.key==='ArrowRight'?.09:0,e.key==='ArrowUp'?.05:e.key==='ArrowDown'?-.05:0);return;}if(e.key==='ArrowUp'||e.key==='ArrowDown'){$('height').value=P.clamp(+$('height').value+(e.key==='ArrowUp'?4:-4),8,100);studio?.setGuide(+$('height').value/100);put('height-value',$('height').value+'%');}else nudge(e.key==='ArrowRight'?1:-1);}else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){e.preventDefault();if(orders&&!orders.canSculpt)return;if(e.shiftKey)values=history.redo();else values=history.undo();updateHistory();}});
$('sound').addEventListener('click',async()=>{musicWanted=!sound.on;write('wheel-clay-music-enabled',musicWanted);if(!musicWanted)sound.stop();else try{await sound.start();}catch{toast(t('soundError'));}render();});
$('studio').addEventListener('pointerdown',enterMusic);$('studio').addEventListener('keydown',enterMusic);
$('sound-settings').addEventListener('click',()=>{const open=$('sound-panel').hidden;$('sound-panel').hidden=!open;$('sound-settings').setAttribute('aria-expanded',String(open));if(open)$('sound-volume').focus({preventScroll:true});});
$('sound-volume').addEventListener('input',e=>{sound.setVolume(Number(e.target.value)/100);write('wheel-clay-volume',Number(e.target.value));});
$('wheel-sound').addEventListener('change',e=>{sound.setWheelEnabled(e.target.checked);write('wheel-clay-wheel-sound',e.target.checked);});
document.addEventListener('pointerdown',e=>{if(!e.target.closest('.audio-control'))closeSoundSettings();});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!$('sound-panel').hidden){closeSoundSettings();$('sound-settings').focus({preventScroll:true});}});
document.addEventListener('visibilitychange',()=>{syncSceneVisibility();if(document.hidden){sound.stop();}else{render();}});window.addEventListener('pagehide',e=>{sound.stop();if(!e.persisted){studio?.dispose();home?.dispose();share?.dispose();pieceView?.dispose();companions?.dispose();}});window.addEventListener('pageshow',e=>{if(e.persisted){syncSceneVisibility();render();}});
orders=createOrders({lang:()=>lang,signal:snapshot,profile:()=>values,rpm:()=>studio?.rpm||0,ready:()=>ready,dirty:()=>dirty,headline:()=>t('headline'),lead:()=>t(phase==='glaze'?'glazeLead':'lead'),save,navigate,
 begin(target,initialProfile,repairInfo){reset();values=P.validProfile(initialProfile)?initialProfile.slice():P.profile('column');form='column';history=P.history(values,form);studio?.setProfile(values,form);studio?.setTarget(target);if(repairInfo){$('height').value=Math.round(repairInfo.center*100);$('brush').value=Math.round(repairInfo.brushRadius*100);studio?.setBrush(repairInfo.brushRadius);studio?.setGuide(repairInfo.center);}dirty=false;render();},
 finish(){setPhase('glaze');studio?.setTarget(null);},exit(){studio?.setTarget(null);render();}});
share=createShareControls({root:$('share-tools'),lang:()=>lang,notify:toast,onView:record=>{
 const pieceCode=encodePiece(record);
 if(!pieceCode)return;
 $('saved-dialog').close();
 navigate('piece='+pieceCode);
}});
pieceView=createPieceView({root:$('shared-piece'),lang:()=>lang,createStudio:trackedStudio,onMakeYours:()=>navigate('studio')});
companions=createCompanions({root:$('co-create'),lang:()=>lang,selected:()=>companionId,onSelect:chooseCompanion,onStart:startFromCompanion});
$('change-companion').addEventListener('click',editCompanion);
home=createHome({root:$('home-intro'),lang:()=>lang,createStudio:trackedStudio,onEnter:enterFromHome,onSimChange:value=>{sim=value;render();}});
const workspaceObserver=new IntersectionObserver(entries=>{workspaceInView=entries[0].isIntersecting&&entries[0].intersectionRect.height>Math.min(100,entries[0].boundingClientRect.height/3);syncSceneVisibility();syncNavigation();},{threshold:[0,.1,.25,.5]});workspaceObserver.observe(document.querySelector('.stage'));
const modalObserver=new MutationObserver(()=>{const next=!!document.querySelector('dialog[open]');if(next!==modalOpen){modalOpen=next;syncSceneVisibility();}});modalObserver.observe(document.body,{subtree:true,attributes:true,attributeFilter:['open']});
translate();navigate(location.hash.slice(1),{push:false});setInterval(()=>{if(!document.hidden)render(true);},350);
// Local glaze assistant. Only the tiny style code and palette ID go in a shared piece.
const ai=$('assistant')
ai.innerHTML='<form id="recipe"><label for="idea"></label><div><input id="idea" maxlength="120" autocomplete="off" required><button type="submit">→</button></div></form><div id="variants" hidden><button type="button"></button><button type="button"></button><button type="button"></button></div><p role="status" id="idea-status"></p>'
let choices=[]
const idea=$('idea'),variants=[...$('variants').children]
function syncAssistant(){
 const zh=lang==='zh'
 const labels=zh?['浅底','深底','纯色']:['Light','Dark','Plain']
 ai.querySelector('label').textContent=zh?'✦ AI 釉面设计':'✦ AI glaze designer'
 idea.placeholder=zh?'试试「青花远山」':'Try “blue mountains”'
 ai.querySelector('form button').setAttribute('aria-label',zh?'生成两款釉面':'Design two glazes')
 $('variants').hidden=!choices.length
 variants.forEach((button,i)=>{
  button.textContent=labels[i]
  button.setAttribute('aria-pressed',String((choices[i]?.pattern||0)===pattern))
 })
 $('idea-status').textContent=pattern?(zh?'已应用 · ':'Applied · ')+t(glaze)+' / '+(zh?['远山','竹叶','海浪','花朵','星月','几何']:['Peaks','Bamboo','Waves','Flowers','Stars','Circles'])[pattern&7]:(zh?'本地模型识别配色与 6 类纹样':'Local model · 6 pattern families')
 document.querySelector('.brand').href='./?lang='+lang+(study?'#story-'+study.id:'')
}
function applyPattern(next){
 pattern=next
 document.body.dataset.pattern=String(!!pattern)
 studio?.setPattern(pattern,getGlaze(glaze).color)
 syncAssistant()
}
function useVariant(i){
 if(saving)return
 const choice=choices[i]
 if(choice){glaze=GLAZES[choice.tone].id;studio?.setGlaze(glaze)}
 applyPattern(choice?.pattern||0)
 dirty=true
 render()
}
function design(){
 const result=suggest(idea.value.trim())
 if(!result.length){
  $('idea-status').textContent=lang==='zh'?'没认出风格，请试试「蓝色海浪」':'Try a color or motif like “blue waves”'
  return
 }
 choices=result
 useVariant(0)
}
variants.forEach((button,i)=>button.onclick=()=>useVariant(i))
$('recipe').onsubmit=e=>{e.preventDefault();design()}
$('language').addEventListener('change',syncAssistant)
syncAssistant()
if(page==='studio'&&study){
 form=study.form
 values=P.fromAnchors(study.outline)
 history=P.history(values,form)
 studio?.setProfile(values,form)
 idea.value=study.prompt
 choices=suggest(study.prompt)
 setPhase('glaze')
 const base=params.get('base')
 useVariant(base==='0'||base==='1'?Number(base):study.base)
}else if(page==='studio'&&params.has('finishId')){
 const design=parseGlaze(params.get('finishId'))
 if(design){
  choices=design.choices
  setPhase('glaze')
  useVariant(design.selected)
 }
 window.history.replaceState(null,'',location.pathname+'?lang='+lang+'#studio')
}else if(page==='studio'&&params.has('sample')){
 const sample=[['深蓝远山','Blue mountains',2,1920],['青绿竹叶','Jade bamboo',0,857],['珊瑚橘花朵','Coral flowers',11,1731]][Number(params.get('sample'))]
 if(sample){
  idea.value=sample[lang==='zh'?0:1]
  choices=[0,8].map(v=>({tone:sample[2],pattern:(sample[3]&~8)|v}))
  setPhase('glaze')
  useVariant((sample[3]>>3)&1)
 }
 window.history.replaceState(null,'',location.pathname+'?lang='+lang+'#studio')
}

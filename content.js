(() => {
  "use strict";

  if (window.__cxAutoPlayerLoaded) {
    return;
  }
  window.__cxAutoPlayerLoaded = true;

  const extensionApi = globalThis.browser ?? globalThis.chrome;

  const DEFAULTS = Object.freeze({
    enabled: true,
    nextDelaySec: 5,
    resumePaused: true,
    muteFallback: true,
    maxSpeed: true,
    showPanel: true,
    captureQuiz: true,
    examCaptureMode: "preview"
  });

  const VIDEO_STALL_MS = 60 * 1000;
  const VIDEO_DETECTION_GRACE_MS = 3000;
  const VIDEO_STATE_TTL_MS = 4500;
  const VIDEO_STATE_HEARTBEAT_MS = 2000;
  const NON_VIDEO_SETTLE_MS = 800;
  const NON_VIDEO_CLICK_DELAY_MS = 800;
  const RATE_OPTION_SELECTOR = [
    ".vjs-playback-rate .vjs-menu-item",
    ".video-js .vjs-menu-item",
    ".vjs-menu-item",
    ".video-js *",
    "#video *",
    "[class*='playback-rate'] [class*='item']",
    "[class*='playbackRate'] [class*='item']",
    "[class*='speed-list'] li",
    "[class*='speedList'] li",
    "[class*='rate-list'] li"
  ].join(",");

  const VIDEO_SELECTORS = [
    "#video_html5_api",
    "video.vjs-tech",
    ".video-js video",
    "video"
  ];

  const NEXT_SELECTORS = [
    "#prevNextFocusNext",
    ".prev_next.next",
    "[id*='prevNextFocusNext']"
  ];

  const VIDEO_PAGE_SELECTORS = [
    "video",
    "iframe.ans-insertvideo-online",
    ".ans-insertvideo-online",
    ".videoContainer",
    ".ans-job-video",
    // 超星音视频播放器 iframe 的路径特征（/ananas/modules/video 或 audio）
    "iframe[src*='ananas']"
  ];

  // 参考 ocsjs 项目 (https://github.com/ocsjs/ocsjs) 中超星题目 DOM 结构：
  // - 作业 / 考试题目容器为 .questionLi
  // - 章节测验题目容器为 .TiMu
  // - 题目标题位于 .splitS-left .mark_name、.line_wid_half.fl/.fr、.Zy_TItle .clearfix
  // - 新版考试页面 exam-ans/exam/test/reVersionTestStartNew / mooc-ans/exam/test/reVersionTestStartNew
  // - 若页面 .mark_info 出现「不允许整卷预览」，则各题为独立新页面（逐题作答）
  const EXAM_URL_RE =
    /reVersionTestStartNew|\/exam\/test|\/mooc2\/exam\/preview/;
  const EXAM_NEXT_QUESTION_SELECTOR = '[onclick="getTheNextQuestion(1)"]';
  const EXAM_NEXT_QUESTION_FALLBACK_SELECTORS = [
    ".nextDiv a",
    ".nextDiv button",
    ".nextDiv [role='button']"
  ];

  const WORK_URL_RE = /\/mooc2\/work\/dowork|work\/doHomeWorkNew|\/work\/view/;

  const PRACTICE_URL_RE = /\/page\/quiz\/stu\/answerQuestion/;

  const QUIZ_FOLDER_LABELS = {
    exam: "考试",
    work: "作业",
    chapter: "章节测验",
    practice: "随堂练习",
    video: "视频答题",
    other: "其他"
  };

  const QUESTION_TYPE_TEXT_RE =
    /(单选题|多选题|判断题|填空题|简答题|论述题|名词解释|计算题|分录题|资料题|连线题|完形填空|阅读理解|共用选项题)/;

  const QUESTION_ROOT_SELECTORS = [".questionLi", ".TiMu"];

  const QUESTION_MARKER_SELECTORS = [
    ".splitS-left .mark_name",
    ".line_wid_half.fl",
    ".line_wid_half.fr",
    ".Zy_TItle .clearfix",
    ".mark_name"
  ];

  const isTopFrame = (() => {
    try {
      return window === window.top;
    } catch {
      return false;
    }
  })();

  let settings = { ...DEFAULTS };
  let boundVideo = null;
  let advanceScheduled = false;
  let advanceTimer = null;
  let advanceSignature = "";
  let clickedSignature = "";
  let scanTimer = null;
  let lastStatusText = "";
  let lastProgressNoticeAt = 0;
  let lastResumeAttemptAt = 0;
  let stallObservedTime = null;
  let stallLastProgressAt = 0;
  let selectedPlaybackRate = 1;
  let pagePlaybackRates = [];
  let rateMenuOpenAttemptedFor = "";
  let applyingPlaybackRate = false;
  let nonVideoSignature = "";
  let nonVideoSince = 0;
  let nonVideoActionSignature = "";
  let promptClickedSignature = "";
  let promptWasVisible = false;
  let videoDetectedInTab = false;
  let videoTaskCompleteInTab = false;
  let videoStateUpdatedAt = 0;
  let videoDetectionReportedFor = "";
  let videoDetectionReportedAt = 0;
  let taskCompletionReportedFor = "";
  let taskCompletionReportedAt = 0;
  let waitingForTaskCompletion = false;
  let frameStartedAt = Date.now();
  let lastVideoSrc = "";
  let panelRoot = null;
  let panelStatus = null;
  let panelToggle = null;
  let quizSignature = "";
  let quizCaptureInProgress = false;
  let quizLastFailureAt = 0;
  let quizFailedSignature = "";
  let lastNativeCaptureError = "";
  let lastHtml2canvasError = "";
  let examLastQuestionNoticeSignature = "";
  let fixedHiddenForCapture = [];
  let taskCheckReadyAt = 0;
  let lastTaskCheckAt = 0;

  function safeSendMessage(message) {
    try {
      const result = extensionApi.runtime.sendMessage(message);
      if (result && typeof result.catch === "function") {
        result.catch(() => {});
      }
    } catch {
      // The extension context can disappear while the tab stays open.
    }
  }

  function getStoredSettings() {
    return new Promise((resolve, reject) => {
      const result = extensionApi.storage.local.get(DEFAULTS);
      if (result && typeof result.then === "function") {
        result.then(resolve, reject);
        return;
      }

      extensionApi.storage.local.get(DEFAULTS, resolve);
    });
  }

  function saveSettings(patch) {
    try {
      const result = extensionApi.storage.local.set(patch);
      if (result && typeof result.catch === "function") {
        result.catch(() => {});
      }
    } catch {
      // Ignore storage errors from a reloading extension.
    }
  }

  function reportStatus(text, tone = "info") {
    if (!text || text === lastStatusText) {
      return;
    }
    lastStatusText = text;
    safeSendMessage({ type: "cx:status", text, tone });
  }

  function normalizeSettings(value) {
    return {
      enabled: value.enabled !== false,
      nextDelaySec: Math.min(
        30,
        Math.max(1, Number.parseInt(value.nextDelaySec, 10) || DEFAULTS.nextDelaySec)
      ),
      resumePaused: value.resumePaused !== false,
      muteFallback: value.muteFallback !== false,
      maxSpeed: value.maxSpeed !== false,
      showPanel: value.showPanel !== false,
      captureQuiz: value.captureQuiz !== false,
      examCaptureMode: value.examCaptureMode === "per-question" ? "per-question" : "preview"
    };
  }

  function findVideo() {
    const candidates = [];
    for (const selector of VIDEO_SELECTORS) {
      for (const element of document.querySelectorAll(selector)) {
        if (element instanceof HTMLVideoElement && !candidates.includes(element)) {
          candidates.push(element);
        }
      }
    }

    if (candidates.length === 0) {
      return null;
    }

    return candidates.sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return rightRect.width * rightRect.height - leftRect.width * leftRect.height;
    })[0];
  }

  function isVisible(element) {
    if (!(element instanceof Element) || !element.isConnected) {
      return false;
    }
    if (element.getClientRects().length === 0) {
      return false;
    }

    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  function findNextButton() {
    for (const selector of NEXT_SELECTORS) {
      const element = document.querySelector(selector);
      if (isVisible(element)) {
        return element;
      }
    }

    const textCandidates = document.querySelectorAll(
      [
        "button",
        "a",
        "[role='button']",
        ".jb_btn",
        ".prev_next",
        "[id*='Next']",
        "[class*='next']",
        "div",
        "span"
      ].join(",")
    );
    const matches = [];
    for (const element of textCandidates) {
      if (
        element.textContent?.replace(/\s+/g, "") === "下一节" &&
        isVisible(element)
      ) {
        matches.push(element);
      }
    }

    matches.sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return leftRect.width * leftRect.height - rightRect.width * rightRect.height;
    });

    for (const element of matches) {
      let candidate = element;
      for (let depth = 0; candidate && depth < 5; depth += 1) {
        const identity = `${candidate.id || ""} ${candidate.className || ""}`;
        if (
          candidate.tagName === "BUTTON" ||
          candidate.tagName === "A" ||
          candidate.getAttribute?.("role") === "button" ||
          candidate.hasAttribute?.("onclick") ||
          /next|prev_next|jb_btn/i.test(identity)
        ) {
          return candidate;
        }
        candidate = candidate.parentElement;
      }
      return element;
    }

    return null;
  }

  function isDisabledControl(element) {
    if (!element) {
      return true;
    }
    let current = element;
    for (let depth = 0; current && depth < 4; depth += 1) {
      if (
        current.disabled ||
        current.getAttribute?.("aria-disabled") === "true" ||
        current.hasAttribute?.("disabled") ||
        /(^|\s)(disabled|is-disabled|btn-disabled)(\s|$)/i.test(
          current.className || ""
        )
      ) {
        return true;
      }
      current = current.parentElement;
    }
    return false;
  }

  function getExamNextQuestionControl() {
    const candidates = [];
    for (const selector of [
      EXAM_NEXT_QUESTION_SELECTOR,
      ...EXAM_NEXT_QUESTION_FALLBACK_SELECTORS
    ]) {
      const preferred = document.querySelector(selector);
      if (preferred && isVisible(preferred) && !candidates.includes(preferred)) {
        candidates.push(preferred);
      }
    }
    for (const element of document.querySelectorAll(
      "button, a, [role='button'], [onclick], [id*='NextQuestion'], [class*='nextQuestion'], [class*='next-question']"
    )) {
      if (!candidates.includes(element) && isVisible(element)) {
        candidates.push(element);
      }
    }

    for (const element of candidates) {
      const text = (element.textContent || "")
        .replace(/[\s>›»→]+/g, "")
        .trim();
      if (text === "下一题") {
        return element;
      }
    }
    return null;
  }

  function getExamProgress(quiz) {
    const sources = collectUniqueElements(document, [
      ".mark_info",
      ".examInfo",
      ".exam-info",
      ".questionCount",
      ".question-count",
      ".questionIndex",
      ".question-index",
      ".exam-question-count",
      ".pager",
      ".pagination"
    ])
      .map((element) => element.textContent || "")
      .join(" ");
    if (!sources) {
      return null;
    }
    const text = sources;
    const patterns = [
      /(?:第\s*)?(\d{1,3})\s*(?:题)?\s*[/／]\s*(?:共\s*)?(\d{1,3})\s*(?:题)?/,
      /(?:第\s*)?(\d{1,3})\s*题\s*[，,、]?\s*共\s*(\d{1,3})\s*题/
    ];
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) {
        const current = Number.parseInt(match[1], 10);
        const total = Number.parseInt(match[2], 10);
        if (total > 0 && current > 0 && current <= total) {
          return { current, total };
        }
      }
    }
    return null;
  }

  function getExamScreenshotMode(quiz) {
    if (!quiz?.isExam) {
      return "non-exam";
    }
    return settings.examCaptureMode === "per-question"
      ? "per-question"
      : "full-preview";
  }

  function isLastExamQuestion(quiz) {
    const control = getExamNextQuestionControl();
    if (!control || isDisabledControl(control)) {
      return true;
    }
    const progress = getExamProgress(quiz);
    return !!progress && progress.current >= progress.total;
  }

  function dispatchMouseActivation(element) {
    const mouseEvent = window.MouseEvent;
    if (typeof mouseEvent !== "function") {
      return false;
    }

    const rect = element.getBoundingClientRect();
    const options = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2
    };

    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      try {
        element.dispatchEvent(new mouseEvent(type, options));
      } catch {
        // Some Firefox builds do not allow synthetic pointer events here.
      }
    }
    return true;
  }

  function scheduleMouseFallback(
    element,
    signature,
    allowIncompletePrompt = false
  ) {
    window.setTimeout(() => {
      if (
        !settings.enabled ||
        !element.isConnected ||
        !isVisible(element) ||
        makeSignature() !== signature ||
        findIncompletePrompt()
      ) {
        return;
      }

      reportStatus("按钮未响应普通点击，正在补发鼠标事件", "wait");
      dispatchMouseActivation(element);
      window.setTimeout(() => {
        if (
          settings.enabled &&
          element.isConnected &&
          isVisible(element) &&
          makeSignature() === signature &&
          !findIncompletePrompt()
        ) {
          clickedSignature = "";
          scheduleAdvanceRetry(signature, 0, allowIncompletePrompt);
        }
      }, 900);
    }, 1000);
  }

  function hasVideoContent() {
    if (VIDEO_PAGE_SELECTORS.some((selector) => !!document.querySelector(selector))) {
      return true;
    }
    // 同源 iframe 内部也可能含视频元素（视频 iframe 与顶层同源时）。
    for (const frame of document.querySelectorAll("iframe")) {
      try {
        const doc = frame.contentDocument;
        if (
          doc &&
          (doc.querySelector("video") ||
            doc.querySelector("#video") ||
            doc.querySelector("#audio"))
        ) {
          return true;
        }
      } catch {
        // 跨域 iframe 无法检查，跳过。
      }
    }
    return false;
  }

  function hasVisibleTaskCompleteText() {
    const candidates = document.querySelectorAll(
      "span, div, p, strong, em, i, [aria-label]"
    );
    for (const element of candidates) {
      const text = element.textContent?.replace(/\s+/g, "") || "";
      const label = element.getAttribute?.("aria-label")?.replace(/\s+/g, "") || "";
      // 用 includes 而非精确匹配：完成标记常与图标字符/其他文字共存（如“✓ 任务点已完成”）。
      if (
        (text.includes("任务点已完成") ||
          label.includes("任务点已完成") ||
          text.includes("已完成任务点") ||
          label.includes("已完成任务点")) &&
        isVisible(element)
      ) {
        return true;
      }
    }
    return false;
  }

  // 参考 ocsjs：超星“任务点是否已完成”的权威标记在顶层页面 window.attachments 里，
  // 每个任务点含 job（未完成）/ isPassed（已完成）字段；音视频任务点 module 为
  // insertvideo / insertaudio。比 DOM 上的 class / 文本更可靠（超星改版后 class 会变）。
  function getCurrentMediaJobId() {
    try {
      const data = window.frameElement && window.frameElement.getAttribute("data");
      if (data) {
        const parsed = JSON.parse(data);
        const id = parsed.jobid || parsed._jobid;
        if (id) {
          return String(id);
        }
      }
    } catch {
      // 跨域 iframe 无法读取 frameElement，忽略。
    }
    return null;
  }

  function detectVideoPassedViaAttachments() {
    try {
      const topWin = window.top || window;
      // Firefox content script 运行在隔离 world，页面全局变量需经 wrappedJSObject 访问。
      const pageWin = topWin.wrappedJSObject || topWin;
      const list = pageWin.attachments;
      if (!list || typeof list.length !== "number" || list.length === 0) {
        return false;
      }

      const isMedia = (item) => {
        if (!item) {
          return false;
        }
        const prop = item.property;
        const module = prop && prop.module;
        return module === "insertvideo" || module === "insertaudio";
      };

      // 优先按当前媒体 iframe 的 jobid 精确匹配（视频 frame 内可用）。
      const jobid = getCurrentMediaJobId();
      if (jobid) {
        for (let i = 0; i < list.length; i += 1) {
          const item = list[i];
          if (!item || !isMedia(item)) {
            continue;
          }
          const itemId = item.jobid || (item.property && item.property._jobid);
          if (itemId && String(itemId) === jobid) {
            return item.isPassed === true;
          }
        }
        return false;
      }

      // 顶层 frame（无 jobid）：任意音视频任务点已通过即视为完成。
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        if (isMedia(item) && item.isPassed === true) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  function isVideoTaskComplete() {
    if (
      document.querySelector(
      [
        ".videoContainer.ans-job-finished",
        ".ans-job-video[aria-label*='任务点已完成']",
        ".ans-job-finished .ans-job-video"
      ].join(",")
      )
    ) {
      return true;
    }

    const videoContext =
      !!findVideo() || hasVideoContent() || hasFreshTabVideoState();
    if (!videoContext) {
      return false;
    }

    if (detectVideoPassedViaAttachments()) {
      return true;
    }

    return hasVisibleTaskCompleteText();
  }

  function reportVideoDetected() {
    const signature = makeSignature();
    const now = Date.now();
    if (
      videoDetectionReportedFor === signature &&
      now - videoDetectionReportedAt < VIDEO_STATE_HEARTBEAT_MS
    ) {
      return;
    }
    videoDetectionReportedFor = signature;
    videoDetectionReportedAt = now;
    videoDetectedInTab = true;
    videoStateUpdatedAt = now;
    safeSendMessage({ type: "cx:video-detected", signature });
  }

  function reportVideoTaskComplete() {
    const signature = makeSignature();
    const now = Date.now();
    if (
      taskCompletionReportedFor === signature &&
      now - taskCompletionReportedAt < VIDEO_STATE_HEARTBEAT_MS
    ) {
      return;
    }
    taskCompletionReportedFor = signature;
    taskCompletionReportedAt = now;
    videoTaskCompleteInTab = true;
    videoStateUpdatedAt = now;
    safeSendMessage({ type: "cx:video-task-complete", signature });
  }

  function hasFreshTabVideoState() {
    if (!videoDetectedInTab && !videoTaskCompleteInTab) {
      return false;
    }
    if (Date.now() - videoStateUpdatedAt < VIDEO_STATE_TTL_MS) {
      return true;
    }

    videoDetectedInTab = false;
    videoTaskCompleteInTab = false;
    return false;
  }

  function findIncompletePrompt() {
    const prompts = document.querySelectorAll(
      "#jobFinishTip, .jobFinishTip, .maskDiv.jobFinishTip, [role='alertdialog'], .popDiv"
    );
    for (const prompt of prompts) {
      const text = prompt.textContent?.replace(/\s+/g, "") || "";
      if (
        (text.includes("任务点未完成") || text.includes("任务点没有完成")) &&
        isVisible(prompt)
      ) {
        return prompt;
      }
    }
    return null;
  }

  function findPromptNextButton(prompt) {
    const candidates = [
      ...prompt.querySelectorAll(
        "a.nextChapter, .nextChapter, a, button, [role='button']"
      ),
      ...document.querySelectorAll("a.nextChapter, .nextChapter")
    ];

    for (const element of candidates) {
      if (
        element.textContent?.replace(/\s+/g, "") === "下一节" &&
        isVisible(element)
      ) {
        return element;
      }
    }
    return null;
  }

  function handleIncompletePrompt() {
    const prompt = findIncompletePrompt();
    if (!prompt) {
      if (promptWasVisible) {
        promptClickedSignature = "";
      }
      promptWasVisible = false;
      return false;
    }

    promptWasVisible = true;
    const button = findPromptNextButton(prompt);
    if (!button) {
      return false;
    }

    const signature = `${makeSignature()}|${prompt.textContent
      ?.replace(/\s+/g, "")
      .slice(0, 80)}`;
    if (signature === promptClickedSignature) {
      return true;
    }

    promptClickedSignature = signature;
    reportStatus("检测到任务点未完成提示，已强制点击“下一节”", "wait");
    button.click();
    return true;
  }

  function makeSignature() {
    const url = location.href || "";
    const title = document.title || "";
    const media = boundVideo?.currentSrc || boundVideo?.src || "";
    return `${url}|${title}|${media}`;
  }

  function scheduleAdvanceRetry(
    signature,
    attempt = 0,
    allowIncompletePrompt = false
  ) {
    if (!settings.enabled || attempt >= 8) {
      return;
    }

    window.setTimeout(() => {
      if (!settings.enabled || makeSignature() !== signature) {
        return;
      }

      const button = findNextButton();
      if (!button) {
        return;
      }
      clickedSignature = signature;
      reportStatus("正在进入下一节", "success");
      button.click();
      scheduleMouseFallback(button, signature, allowIncompletePrompt);
      if (allowIncompletePrompt) {
        window.setTimeout(handleIncompletePrompt, 300);
        window.setTimeout(handleIncompletePrompt, 1500);
      }
    }, 3000);
  }

  function clickNextLesson({
    signature = makeSignature(),
    reason = "本节已结束",
    allowIncompletePrompt = false
  } = {}) {
    if (!settings.enabled) {
      return false;
    }
    if (allowIncompletePrompt && handleIncompletePrompt()) {
      return true;
    }
    if (signature && signature === clickedSignature) {
      return false;
    }

    const button = findNextButton();
    if (!button) {
      scheduleAdvanceRetry(signature, 0, allowIncompletePrompt);
      return false;
    }

    clickedSignature = signature;
    reportStatus(`${reason}，已点击“下一节”`, "success");
    button.click();
    scheduleMouseFallback(button, signature, allowIncompletePrompt);
    if (allowIncompletePrompt) {
      window.setTimeout(handleIncompletePrompt, 300);
      window.setTimeout(handleIncompletePrompt, 1500);
    }
    // 点击“下一节”后延迟重置前进状态，让下一节能重新触发任务点检测与前进
    // （否则连续多个已完成的任务点只会跳一节就停）。
    window.setTimeout(resetAdvanceState, 1500);
    return true;
  }

  function scrollPageToBottom() {
    try {
      const scrollingElement = document.scrollingElement || document.documentElement;
      window.scrollTo(0, Math.max(scrollingElement.scrollHeight, document.body?.scrollHeight || 0));
    } catch {
      // Some embedded viewers block window scrolling.
    }

    for (const element of document.querySelectorAll("*")) {
      if (!(element instanceof Element)) {
        continue;
      }
      if (element.scrollHeight <= element.clientHeight + 60) {
        continue;
      }

      const overflowY = getComputedStyle(element).overflowY;
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        element.scrollTop = element.scrollHeight;
      }
    }
  }

  function advanceNonVideoPage(signature) {
    if (
      !settings.enabled ||
      makeSignature() !== signature ||
      hasVideoContent() ||
      hasFreshTabVideoState() ||
      nonVideoActionSignature === signature ||
      !findNextButton()
    ) {
      return false;
    }

    nonVideoActionSignature = signature;
    scrollPageToBottom();
    reportStatus("已滚动到课件底部，正在进入下一节", "info");

    window.setTimeout(() => {
      if (
        !settings.enabled ||
        makeSignature() !== signature ||
        hasVideoContent() ||
        hasFreshTabVideoState()
      ) {
        return;
      }
      scrollPageToBottom();
      clickNextLesson({
        signature,
        reason: "非视频课件已完成",
        allowIncompletePrompt: true
      });
    }, NON_VIDEO_CLICK_DELAY_MS);

    return true;
  }

  function handleNonVideoPage() {
    if (hasVideoContent()) {
      nonVideoSignature = "";
      nonVideoSince = 0;
      nonVideoActionSignature = "";
      return false;
    }

    const hasNextButton = !!findNextButton();
    const scrollHeight = Math.max(
      document.scrollingElement?.scrollHeight || 0,
      document.documentElement?.scrollHeight || 0,
      document.body?.scrollHeight || 0
    );
    const canScroll = scrollHeight > window.innerHeight + 80;

    if (!hasNextButton && !canScroll) {
      nonVideoSignature = "";
      nonVideoSince = 0;
      nonVideoActionSignature = "";
      return false;
    }

    const signature = makeSignature();
    if (signature !== nonVideoSignature) {
      nonVideoSignature = signature;
      nonVideoSince = Date.now();
      nonVideoActionSignature = "";
      if (hasNextButton) {
        reportStatus("检测到非视频课件，准备滚动到底部并进入下一节", "info");
        window.setTimeout(
          () => advanceNonVideoPage(signature),
          NON_VIDEO_SETTLE_MS
        );
      }
      scrollPageToBottom();
      return true;
    }

    scrollPageToBottom();
    if (!hasNextButton) {
      return true;
    }

    if (Date.now() - nonVideoSince < NON_VIDEO_SETTLE_MS) {
      return true;
    }
    return advanceNonVideoPage(signature) || true;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) {
      return "--:--";
    }
    const rounded = Math.floor(seconds);
    const hours = Math.floor(rounded / 3600);
    const minutes = Math.floor((rounded % 3600) / 60);
    const secs = rounded % 60;
    const pair = (value) => String(value).padStart(2, "0");
    return hours > 0
      ? `${hours}:${pair(minutes)}:${pair(secs)}`
      : `${minutes}:${pair(secs)}`;
  }

  function parsePlaybackRate(value) {
    if (value === null || value === undefined) {
      return null;
    }

    const text = String(value).replace(/\s+/g, "").replace("×", "x");
    const match = text.match(/(\d+(?:\.\d+)?)(?:x|倍速?)/i);
    if (!match) {
      return null;
    }

    const rate = Number.parseFloat(match[1]);
    return Number.isFinite(rate) && rate >= 0.25 && rate <= 16 ? rate : null;
  }

  function getPagePlaybackRateOptions() {
    const optionsByRate = new Map();
    for (const element of document.querySelectorAll(RATE_OPTION_SELECTOR)) {
      if (
        element.classList?.contains("disabled") ||
        element.classList?.contains("vjs-disabled") ||
        element.getAttribute?.("aria-disabled") === "true"
      ) {
        continue;
      }

      const text = String(element.textContent || "").trim();
      for (const value of [
        text.length <= 24 ? text : "",
        element.getAttribute?.("title"),
        element.getAttribute?.("aria-label"),
        element.getAttribute?.("data-rate"),
        element.getAttribute?.("data-speed"),
        element.getAttribute?.("value")
      ]) {
        const rate = parsePlaybackRate(value);
        if (rate !== null && !optionsByRate.has(rate)) {
          optionsByRate.set(rate, element);
        }
      }
    }
    return [...optionsByRate.entries()]
      .map(([rate, element]) => ({ rate, element }))
      .sort((left, right) => left.rate - right.rate);
  }

  function getPagePlaybackRates(options = getPagePlaybackRateOptions()) {
    return options.map((option) => option.rate);
  }

  function findRateMenuTrigger() {
    const selectors = [
      ".vjs-playback-rate",
      "[class*='playback-rate'] button",
      "[class*='playbackRate'] button",
      "[class*='speed'] button",
      "[aria-label*='倍速']",
      "[title*='倍速']",
      "[aria-label*='播放速度']",
      "[title*='播放速度']"
    ];

    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        if (isVisible(element)) {
          return element;
        }
      }
    }

    for (const element of document.querySelectorAll(
      "button, [role='button'], .vjs-button"
    )) {
      const label = `${element.textContent || ""} ${element.getAttribute?.(
        "title"
      ) || ""} ${element.getAttribute?.("aria-label") || ""}`;
      if (label.includes("倍速") && isVisible(element)) {
        return element;
      }
    }
    return null;
  }

  function openRateMenuOnce() {
    const signature = makeSignature();
    if (rateMenuOpenAttemptedFor === signature) {
      return;
    }

    const trigger = findRateMenuTrigger();
    if (!trigger) {
      return;
    }

    rateMenuOpenAttemptedFor = signature;
    try {
      trigger.click();
      window.setTimeout(applyPlaybackRate, 250);
    } catch {
      // The player may rebuild its controls while the menu is opening.
    }
  }

  function applyPlaybackRate() {
    const video = boundVideo;
    if (!video) {
      return;
    }

    const rateOptions = getPagePlaybackRateOptions();
    pagePlaybackRates = getPagePlaybackRates(rateOptions);
    let targetRate = 1;
    if (settings.maxSpeed && pagePlaybackRates.length > 0) {
      targetRate = pagePlaybackRates[pagePlaybackRates.length - 1];
    } else if (settings.maxSpeed) {
      openRateMenuOnce();
    }

    applyingPlaybackRate = true;
    try {
      const targetOption = rateOptions.find((option) => option.rate === targetRate);
      const optionKey = `${makeSignature()}|${targetRate}`;
      if (targetRate > 1 && targetOption && optionKey !== rateMenuOpenAttemptedFor) {
        rateMenuOpenAttemptedFor = optionKey;
        try {
          targetOption.element.click();
        } catch {
          // Fall back to setting the media element rate directly.
        }
      }
      video.playbackRate = targetRate;
      video.defaultPlaybackRate = targetRate;
      selectedPlaybackRate = video.playbackRate;
    } catch {
      video.playbackRate = 1;
      video.defaultPlaybackRate = 1;
      selectedPlaybackRate = 1;
    }
    applyingPlaybackRate = false;

    if (settings.maxSpeed && pagePlaybackRates.length > 0) {
      reportStatus(`使用页面允许的最高倍速 ${selectedPlaybackRate}x`, "info");
    } else if (settings.maxSpeed) {
      reportStatus("尚未检测到页面倍速选项，暂按 1x 播放", "wait");
    }
  }

  function onRateChange() {
    if (
      applyingPlaybackRate ||
      !settings.enabled ||
      !settings.maxSpeed ||
      !boundVideo
    ) {
      return;
    }

    if (boundVideo.playbackRate + 0.01 < selectedPlaybackRate) {
      window.setTimeout(applyPlaybackRate, 250);
    }
  }

  function resetStallTracking() {
    stallObservedTime = Number.isFinite(boundVideo?.currentTime)
      ? boundVideo.currentTime
      : null;
    stallLastProgressAt = Date.now();
  }

  function markVideoProgress() {
    if (!boundVideo || !Number.isFinite(boundVideo.currentTime)) {
      return;
    }

    const currentTime = boundVideo.currentTime;
    if (
      stallObservedTime === null ||
      currentTime < stallObservedTime ||
      Math.abs(currentTime - stallObservedTime) >= 0.1
    ) {
      stallObservedTime = currentTime;
      stallLastProgressAt = Date.now();
    }
  }

  function checkVideoStall() {
    if (
      !settings.enabled ||
      !boundVideo ||
      advanceScheduled
    ) {
      return;
    }

    markVideoProgress();
    if (Date.now() - stallLastProgressAt >= VIDEO_STALL_MS) {
      reportStatus("视频已连续 1 分钟没有播放进度，正在进入下一节", "wait");
      triggerAdvance("视频卡住或播放结束超过 1 分钟", 0, true);
    }
  }

  async function ensurePlaying(reason = "") {
    const video = boundVideo;
    if (!settings.enabled || !video || video.ended) {
      return;
    }
    if (!video.paused) {
      return;
    }
    applyPlaybackRate();

    try {
      await video.play();
      if (reason) {
        reportStatus(reason, "info");
      }
    } catch {
      if (!settings.muteFallback) {
        reportStatus("浏览器阻止了自动播放，请点击一次播放器", "wait");
        return;
      }

      video.muted = true;
      try {
        await video.play();
        reportStatus("浏览器限制有声自动播放，目前为静音播放", "wait");
      } catch {
        reportStatus("自动播放被拦截，请点击一次播放器", "wait");
      }
    }
  }

  function resetAdvanceState() {
    advanceScheduled = false;
    advanceSignature = "";
    clickedSignature = "";
    waitingForTaskCompletion = false;
    if (advanceTimer) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
  }

  function maybeAdvanceCompletedVideo() {
    const taskComplete = videoTaskCompleteInTab || isVideoTaskComplete();
    if (!taskComplete || !findNextButton() || advanceScheduled) {
      return false;
    }

    waitingForTaskCompletion = false;
    triggerAdvance("视频任务点已完成", settings.nextDelaySec * 1000, false);
    return true;
  }

  // 视频开始播放后 3 秒，再每隔 5 秒检查一次任务点是否已完成。
  // 实际检查由 rescan（每 2 秒）驱动，这里只做时间节流；各 frame 独立计时，
  // 顶层 frame 能看到“任务点已完成”文字，视频 frame 能读 attachments，两路协同。
  function scheduleTaskCheck() {
    taskCheckReadyAt = Date.now() + 3000;
    lastTaskCheckAt = 0;
  }

  function checkTaskCompletionOnSchedule(localTaskComplete) {
    const now = Date.now();
    if (taskCheckReadyAt === 0) {
      // 首次在某个 frame 检测到视频页面：3 秒后开始检查（onVideoPlay 会重新校准）。
      taskCheckReadyAt = now + 3000;
    }
    if (now < taskCheckReadyAt) {
      return;
    }
    if (now - lastTaskCheckAt < 5000) {
      return;
    }
    lastTaskCheckAt = now;
    const taskComplete = videoTaskCompleteInTab || localTaskComplete;
    if (taskComplete) {
      maybeAdvanceCompletedVideo();
    }
  }

  function triggerAdvance(reason, delayMs, allowIncompletePrompt = false) {
    if (!settings.enabled || advanceScheduled) {
      return;
    }

    advanceScheduled = true;
    advanceSignature = makeSignature();
    if (delayMs > 0) {
      reportStatus(`${reason}，${Math.round(delayMs / 1000)} 秒后进入下一节`, "success");
    }

    advanceTimer = window.setTimeout(() => {
      if (!settings.enabled || !advanceScheduled) {
        return;
      }

      const signature = advanceSignature || makeSignature();
      safeSendMessage({
        type: "cx:advance-request",
        signature,
        allowIncompletePrompt
      });
      clickNextLesson({ signature, reason, allowIncompletePrompt });
    }, delayMs);
  }

  function onVideoEnded() {
    waitingForTaskCompletion = true;
    reportStatus("视频播放完毕，等待任务点标记为“已完成”", "wait");
    maybeAdvanceCompletedVideo();
  }

  function onVideoPaused() {
    if (
      !settings.enabled ||
      !settings.resumePaused ||
      !boundVideo ||
      boundVideo.ended
    ) {
      return;
    }

    window.setTimeout(() => {
      if (
        !settings.enabled ||
        !settings.resumePaused ||
        !boundVideo ||
        !boundVideo.paused ||
        boundVideo.ended
      ) {
        return;
      }

      const now = Date.now();
      if (now - lastResumeAttemptAt < 5000) {
        return;
      }
      lastResumeAttemptAt = now;
      ensurePlaying("检测到视频暂停，已继续播放");
    }, 2500);
  }

  function onTimeUpdate() {
    if (!boundVideo || !Number.isFinite(boundVideo.duration)) {
      return;
    }

    markVideoProgress();

    const now = Date.now();
    if (now - lastProgressNoticeAt < 5000) {
      return;
    }
    lastProgressNoticeAt = now;

    reportStatus(
      `正在播放 ${formatTime(boundVideo.currentTime)} / ${formatTime(
        boundVideo.duration
      )}（${selectedPlaybackRate}x）`,
      "playing"
    );
  }

  function unbindVideo() {
    if (!boundVideo) {
      return;
    }

    boundVideo.removeEventListener("canplay", onVideoReady);
    boundVideo.removeEventListener("loadedmetadata", onVideoReady);
    boundVideo.removeEventListener("play", onVideoPlay);
    boundVideo.removeEventListener("pause", onVideoPaused);
    boundVideo.removeEventListener("ended", onVideoEnded);
    boundVideo.removeEventListener("timeupdate", onTimeUpdate);
    boundVideo.removeEventListener("ratechange", onRateChange);
    boundVideo = null;
  }

  function onVideoReady() {
    if (!boundVideo) {
      return;
    }
    applyPlaybackRate();
    resetAdvanceState();
    resetStallTracking();
    reportStatus(`视频已加载，正在以 ${selectedPlaybackRate}x 播放`, "info");
    ensurePlaying();
  }

  function onVideoPlay() {
    reportStatus(`视频正在自动播放（${selectedPlaybackRate}x）`, "playing");
    scheduleTaskCheck();
  }

  function bindVideo(video) {
    if (video === boundVideo) {
      return;
    }

    unbindVideo();
    boundVideo = video;
    resetAdvanceState();
    resetStallTracking();

    video.autoplay = true;
    video.preload = video.preload === "none" ? "auto" : video.preload;
    applyPlaybackRate();

    video.addEventListener("canplay", onVideoReady);
    video.addEventListener("loadedmetadata", onVideoReady);
    video.addEventListener("play", onVideoPlay);
    video.addEventListener("pause", onVideoPaused);
    video.addEventListener("ended", onVideoEnded);
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("ratechange", onRateChange);

    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      onVideoReady();
    } else {
      reportStatus("发现课程视频，等待加载", "info");
    }
  }

  function findVideoIframe() {
    return (
      document.querySelector("iframe[src*='ananas']") ||
      document.querySelector("iframe.ans-insertvideo-online") ||
      document.querySelector(".ans-insertvideo-online iframe") ||
      null
    );
  }

  // 检测视频 iframe 切换（超星切换章节不改网址，只替换视频 iframe 的 src）。
  // 切换后重置“视频检测宽限期”，给新视频 iframe 3 秒加载时间，避免误判为非视频课件。
  function detectVideoChange() {
    const iframe = findVideoIframe();
    const src = iframe ? iframe.src || "" : "";
    if (src === lastVideoSrc) {
      return false;
    }
    lastVideoSrc = src;
    frameStartedAt = Date.now();
    taskCheckReadyAt = 0;
    lastTaskCheckAt = 0;
    nonVideoSignature = "";
    nonVideoSince = 0;
    nonVideoActionSignature = "";
    resetAdvanceState();
    return true;
  }

  function rescan() {
    if (!settings.enabled) {
      return;
    }

    detectVideoChange();

    if (settings.captureQuiz) {
      maybeCaptureQuiz();
    }

    const video = findVideo();
    const localVideoPage = hasVideoContent();
    const localTaskComplete = isVideoTaskComplete();

    if (video || localVideoPage) {
      reportVideoDetected();
    }
    if (localTaskComplete) {
      reportVideoTaskComplete();
    }

    const onVideoPage =
      !!video ||
      localVideoPage ||
      localTaskComplete ||
      hasFreshTabVideoState();

    if (onVideoPage) {
      if (video) {
        bindVideo(video);
        applyPlaybackRate();
        checkVideoStall();
        if (video.paused && !video.ended && !advanceScheduled) {
          ensurePlaying("视频处于暂停状态，正在继续播放");
        }
      }

      checkTaskCompletionOnSchedule(localTaskComplete);
      return;
    }

    if (Date.now() - frameStartedAt < VIDEO_DETECTION_GRACE_MS) {
      return;
    }

    if (shouldBlockAdvanceForQuiz()) {
      return;
    }

    if (handleIncompletePrompt()) {
      return;
    }

    handleNonVideoPage();
  }

  function getDirectText(element) {
    if (!element) {
      return "";
    }
    let text = "";
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        text += node.textContent || "";
      }
    }
    return text.replace(/\s+/g, "");
  }

  function collectQuestionRoots() {
    const roots = [];
    for (const selector of QUESTION_ROOT_SELECTORS) {
      for (const element of document.querySelectorAll(selector)) {
        if (isVisible(element) && !roots.includes(element)) {
          roots.push(element);
        }
      }
    }
    // 若页面同时命中嵌套的 .TiMu/.questionLi，只保留最外层题目容器。
    return roots.filter(
      (root) => !roots.some((other) => other !== root && other.contains(root))
    );
  }

  function collectQuestionMarkers() {
    const markers = [];
    for (const selector of QUESTION_MARKER_SELECTORS) {
      for (const element of document.querySelectorAll(selector)) {
        if (!isVisible(element)) {
          continue;
        }
        const text =
          getDirectText(element) || element.textContent?.replace(/\s+/g, "") || "";
        if (QUESTION_TYPE_TEXT_RE.test(text) && !markers.includes(element)) {
          markers.push(element);
        }
      }
    }

    if (markers.length === 0) {
      for (const element of document.querySelectorAll(
        "h3, h4, h5, .mark_name, .clearfix, strong, b, label, span"
      )) {
        if (!isVisible(element)) {
          continue;
        }
        const text = getDirectText(element);
        if (
          text &&
          text.length <= 20 &&
          QUESTION_TYPE_TEXT_RE.test(text) &&
          !markers.includes(element)
        ) {
          markers.push(element);
        }
      }
    }
    return markers;
  }

  function getCommonAncestor(elements) {
    if (!elements || elements.length === 0) {
      return null;
    }
    const containsAll = (node) =>
      !!node && elements.every((el) => node.contains(el));

    let ancestor = elements[0].parentElement;
    while (ancestor && ancestor !== document.documentElement && !containsAll(ancestor)) {
      ancestor = ancestor.parentElement;
    }
    if (!containsAll(ancestor)) {
      return document.body || document.documentElement;
    }
    return ancestor || document.body || document.documentElement;
  }

  function classifyQuizByUrl() {
    const href = location.href || "";
    if (EXAM_URL_RE.test(href)) {
      return { type: "exam", label: "考试", isExam: true };
    }
    if (WORK_URL_RE.test(href)) {
      return { type: "work", label: "作业", isExam: false };
    }
    if (PRACTICE_URL_RE.test(href)) {
      return { type: "practice", label: "随堂练习", isExam: false };
    }
    return null;
  }

  function detectQuiz() {
    const urlClass = classifyQuizByUrl();

    const roots = collectQuestionRoots();
    if (roots.length > 0) {
      const isChapter = roots.some((root) => root.matches?.(".TiMu"));
      const type = urlClass?.type || (isChapter ? "chapter" : "work");
      const label = urlClass?.label || (isChapter ? "章节测验" : "作业");
      return {
        container: getCommonAncestor(roots),
        roots,
        count: roots.length,
        type,
        label,
        isExam: !!urlClass?.isExam
      };
    }

    const markers = collectQuestionMarkers();
    if (markers.length > 0) {
      const videoContext = hasVideoContent() || !!findVideo();
      const type = urlClass?.type || (videoContext ? "video" : "other");
      const label = urlClass?.label || (videoContext ? "视频答题" : "答题");
      return {
        container: getCommonAncestor(markers),
        roots: [],
        count: markers.length,
        type,
        label,
        isExam: !!urlClass?.isExam
      };
    }

    if (urlClass) {
      return {
        container: document.body || document.documentElement,
        roots: [],
        count: 0,
        type: urlClass.type,
        label: urlClass.label,
        isExam: urlClass.isExam
      };
    }

    return null;
  }

  // 仅正式考试需要暂停自动进入下一节；非考试答题（章节测验/作业/随堂练习/视频答题）
  // 仍按原有逻辑自动进入下一节，但必须先等截图完成。
  function shouldBlockAdvanceForQuiz() {
    if (!settings.captureQuiz) {
      return false;
    }
    const quiz = detectQuiz();
    if (!quiz) {
      return false;
    }
    if (quiz.isExam) {
      return true;
    }

    const signature = buildQuizContentSignature(quiz);
    return (
      quizCaptureInProgress ||
      quizFailedSignature === signature ||
      quizSignature !== signature
    );
  }

  function hashText(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) {
      hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    }
    return hash.toString(36);
  }

  function buildQuizContentSignature(quiz) {
    const contentRoots = (quiz.roots?.length ? quiz.roots : [quiz.container])
      .filter(Boolean)
      .map(
        (root) =>
          (root.matches?.(".questionLi") ? root : root.querySelector?.(".questionLi")) ||
          root
      );
    const rootText = contentRoots.map((root) => root.textContent || "").join("\n");
    const rootIdentity = contentRoots
      .map((root) => {
        const nodes = [
          root,
          ...Array.from(root.querySelectorAll?.("[data], [data-id], [questionid]") || [])
        ].slice(0, 6);
        return nodes
          .map((node) =>
            [
              node.getAttribute?.("data"),
              node.getAttribute?.("data-id"),
              node.getAttribute?.("questionid")
            ]
              .filter(Boolean)
              .join(":")
          )
          .filter(Boolean)
          .join("|");
      })
      .join("|");
    return `${location.href}|${quiz.type}|${quiz.count}|${hashText(
      `${rootIdentity}\n${rootText.slice(0, 12000)}`
    )}`;
  }

  function collectUniqueElements(root, selectors) {
    const result = [];
    for (const selector of selectors) {
      let elements = [];
      try {
        elements = Array.from(root.querySelectorAll(selector));
      } catch {
        continue;
      }
      for (const element of elements) {
        if (!result.includes(element)) {
          result.push(element);
        }
      }
    }
    return result;
  }

  function extractQuestionNumber(quiz) {
    const sources = [];
    if (quiz.count === 1 && quiz.container) {
      const root = quiz.container.querySelector(".questionLi, .TiMu");
      if (root && root !== quiz.container) {
        sources.push(root.textContent || "");
      }
    }
    sources.push(quiz.container?.textContent || "");
    const text = sources.join("\n").replace(/\s+/g, "");

    let match = text.match(/第\s*(\d{1,3})\s*题/);
    if (match) {
      return parseInt(match[1], 10);
    }
    // 逐题考试常见“当前题/总题数”进度
    match = text.match(/(\d{1,3})\s*\/\s*(\d{1,3})/);
    if (match && parseInt(match[2], 10) > 1) {
      return parseInt(match[1], 10);
    }
    return null;
  }

  function extractNumberFromQuestionRoot(root) {
    const markerTexts = collectUniqueElements(root, [
      ".mark_name",
      ".Zy_TItle .clearfix",
      ".splitS-left .mark_name",
      ".line_wid_half.fl",
      ".line_wid_half.fr",
      "h3",
      "h4"
    ])
      .map((element) => element.textContent?.replace(/\s+/g, " ").trim() || "")
      .filter(Boolean);
    if (root.textContent) {
      markerTexts.push(root.textContent.slice(0, 300));
    }

    for (const text of markerTexts) {
      let match = text.match(/第\s*(\d{1,3})\s*题/);
      if (match) {
        return Number.parseInt(match[1], 10);
      }
      match = text.match(/^\s*(\d{1,3})\s*[.．、]\s*/);
      if (match) {
        return Number.parseInt(match[1], 10);
      }
    }
    return null;
  }

  function extractQuestionNumbers(quiz) {
    const questionRoots = [];
    const addRoot = (root) => {
      if (root && !questionRoots.includes(root) && isVisible(root)) {
        questionRoots.push(root);
      }
    };

    for (const root of quiz.roots?.length ? quiz.roots : [quiz.container]) {
      if (!root) {
        continue;
      }
      const nestedQuestions = Array.from(
        root.querySelectorAll?.(".questionLi, .TiMu") || []
      );
      if (nestedQuestions.length) {
        nestedQuestions.forEach(addRoot);
      } else {
        addRoot(root);
      }
    }

    const numbers = questionRoots
      .map(extractNumberFromQuestionRoot)
      .filter((number) => Number.isInteger(number) && number > 0);

    if (!numbers.length) {
      const current = document.querySelector(
        ".topicNumber_list li.current, .questionNum.current, .currentQuestion"
      );
      const currentNumber = current
        ? Number.parseInt((current.textContent || "").replace(/\D/g, ""), 10)
        : null;
      if (Number.isInteger(currentNumber) && currentNumber > 0) {
        numbers.push(currentNumber);
      }
    }

    if (!numbers.length) {
      const progress = getExamProgress(quiz);
      if (progress) {
        numbers.push(progress.current);
      }
    }

    return [...new Set(numbers)].sort((left, right) => left - right);
  }

  function buildQuestionNumberSuffix(quiz) {
    const numbers = extractQuestionNumbers(quiz);
    if (!numbers.length) {
      return "";
    }
    if (numbers.length === 1) {
      return `_第${numbers[0]}题`;
    }
    return `_第${numbers[0]}至${numbers[numbers.length - 1]}题`;
  }

  function buildScreenshotStamp() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, "0");
    return (
      now.getFullYear() +
      pad(now.getMonth() + 1) +
      pad(now.getDate()) +
      "_" +
      pad(now.getHours()) +
      pad(now.getMinutes()) +
      pad(now.getSeconds()) +
      "_" +
      String(now.getMilliseconds()).padStart(3, "0")
    );
  }

  function buildQuizFilename(quiz, screenIndex = 0, screenCount = 1, stampOverride = "") {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, "0");
    const stamp =
      stampOverride ||
      [
        now.getFullYear(),
        pad(now.getMonth() + 1),
        pad(now.getDate())
      ].join("") +
        "_" +
        [pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds())].join("") +
        (quiz.count === 1 ? "_" + String(now.getMilliseconds()).padStart(3, "0") : "");

    const title =
      (document.title || "")
        .replace(/[\\/:*?"<>|\r\n\t]/g, "")
        .trim()
        .slice(0, 40) || quiz.label;

    const suffix = buildQuestionNumberSuffix(quiz);
    const screenSuffix =
      screenCount > 1 && screenIndex > 0 ? `_第${screenIndex}屏` : "";
    return `${title}_${quiz.label}${suffix}${screenSuffix}_${stamp}.png`;
  }

  // 获取当前章节名称，用于把不同章节的章节测验截图分到不同子文件夹。
  function getChapterName() {
    const candidates = [];
    // 顶层目录里当前激活的章节名（ocsjs 中的 .posCatalog_active）。
    try {
      const topDoc = (window.top || window).document;
      const active = topDoc.querySelector(".posCatalog_active");
      if (active) {
        candidates.push(active.textContent || "");
      }
    } catch {
      // 跨域 iframe 无法访问顶层。
    }
    // 页面标题兜底。
    candidates.push(document.title || "");
    // URL 里的章节相关参数兜底（chapterId 等数字也能区分不同章节）。
    try {
      const url = new URL(location.href);
      for (const key of ["chapterId", "chapterid", "knowledgeId"]) {
        const value = url.searchParams.get(key);
        if (value) {
          candidates.push(value);
        }
      }
    } catch {
      // ignore
    }

    for (const raw of candidates) {
      const text = String(raw || "")
        .replace(/[\s\\/:*?"<>|]+/g, "")
        .trim();
      if (text) {
        return text.slice(0, 30);
      }
    }
    return "未分类";
  }

  function quizFolder(quiz) {
    const base = QUIZ_FOLDER_LABELS[quiz.type] || QUIZ_FOLDER_LABELS.other;
    if (quiz.type === "chapter") {
      return `${base}/${getChapterName()}`;
    }
    return base;
  }

  function isCrossOriginUrl(url) {
    if (!url || typeof url !== "string") {
      return false;
    }
    try {
      const parsed = new URL(url, location.href);
      if (parsed.protocol === "data:" || parsed.protocol === "blob:") {
        return false;
      }
      return parsed.origin !== location.origin;
    } catch {
      return false;
    }
  }

  function extractBackgroundImageUrl(cssValue) {
    const match = String(cssValue || "").match(/url\((["']?)(.*?)\1\)/);
    return match ? match[2] : "";
  }

  function imageHasCrossOriginSource(img) {
    const srcset = img.getAttribute("srcset") || "";
    if (srcset) {
      for (const part of srcset.split(",")) {
        const url = part.trim().split(/\s+/)[0];
        if (isCrossOriginUrl(url)) {
          return true;
        }
      }
    }
    const src = img.currentSrc || img.getAttribute("src") || "";
    return isCrossOriginUrl(src);
  }

  // html2canvas 的 onclone 回调：在克隆文档里移除跨域图片/跨域背景图，
  // 避免画布被污染后 toBlob/toDataURL 抛出 SecurityError("The operation is insecure")。
  function sanitizeCloneForCapture(cloneDoc) {
    try {
      const win = cloneDoc.defaultView || cloneDoc.ownerDocument?.defaultView || null;
      for (const img of Array.from(cloneDoc.querySelectorAll("img"))) {
        if (imageHasCrossOriginSource(img)) {
          img.remove();
        }
      }
      for (const svgImg of Array.from(cloneDoc.querySelectorAll("svg image"))) {
        const href =
          svgImg.getAttribute("href") ||
          svgImg.getAttribute("xlink:href") ||
          "";
        if (isCrossOriginUrl(href)) {
          svgImg.remove();
        }
      }
      for (const el of Array.from(cloneDoc.querySelectorAll("*"))) {
        let bg = "";
        try {
          bg = win?.getComputedStyle(el)?.backgroundImage || "";
        } catch {
          bg = el.style?.backgroundImage || "";
        }
        if (bg && bg !== "none" && isCrossOriginUrl(extractBackgroundImageUrl(bg))) {
          el.style.backgroundImage = "none";
          el.style.background = "none";
        }
      }
    } catch {
      // 净化为尽力而为，失败也不影响后续截图。
    }
  }

  // html2canvas 渲染 canvas/video/iframe 时可能读取其像素(getImageData)而触发
  // SecurityError，直接忽略这些元素，避免污染画布。
  function shouldIgnoreElement(element) {
    if (!(element instanceof Element)) {
      return false;
    }
    const tag = element.tagName;
    return tag === "CANVAS" || tag === "VIDEO" || tag === "IFRAME";
  }

  function downloadBlob(blob, filename) {
    try {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.rel = "noopener";
      anchor.style.display = "none";
      (document.body || document.documentElement).appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      return true;
    } catch {
      return false;
    }
  }

  function sendMessageForResult(message) {
    return new Promise((resolve) => {
      try {
        if (extensionApi === globalThis.browser && globalThis.browser) {
          const result = extensionApi.runtime.sendMessage(message);
          if (result && typeof result.then === "function") {
            result.then(resolve, () => resolve(false));
            return;
          }
        }
        extensionApi.runtime.sendMessage(message, (response) => {
          if (extensionApi.runtime.lastError) {
            resolve(false);
          } else {
            resolve(response);
          }
        });
      } catch {
        resolve(false);
      }
    });
  }

  async function saveQuizImage(blob, filename, folder) {
    const saved = await sendMessageForResult({
      type: "cx:save-quiz-image",
      blob,
      filename,
      folder
    });
    if (saved === true) {
      return true;
    }
    // 兜底：锚点下载无法指定子目录，把分类放进文件名，保证可区分。
    return downloadBlob(blob, `[${folder}]${filename}`);
  }

  function wait(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function loadImage(dataUrl) {
    return new Promise((resolve) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = dataUrl;
    });
  }

  async function captureVisibleTabNow() {
    const result = await sendMessageForResult({ type: "cx:capture-tab" });
    if (result && result.ok && typeof result.dataUrl === "string") {
      lastNativeCaptureError = "";
      return result.dataUrl;
    }
    lastNativeCaptureError = result?.error || "无返回";
    return null;
  }

  function hideFixedElements() {
    const hidden = [];
    try {
      for (const el of document.querySelectorAll("*")) {
        const position = getComputedStyle(el).position;
        if (position === "fixed" || position === "sticky") {
          hidden.push({ el, visibility: el.style.visibility });
          el.style.visibility = "hidden";
        }
      }
      // 面板挂在 documentElement 下，必须单独确保被隐藏，否则会被截进图里。
      const panelHost = document.getElementById("cx-auto-player-host");
      if (panelHost && !hidden.some((item) => item.el === panelHost)) {
        hidden.push({ el: panelHost, visibility: panelHost.style.visibility });
        panelHost.style.visibility = "hidden";
      }
    } catch {
      // ignore
    }
    return hidden;
  }

  function restoreElements(hidden) {
    for (const item of hidden) {
      try {
        item.el.style.visibility = item.visibility;
      } catch {
        // ignore
      }
    }
  }

  function imageToCanvas(image) {
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return null;
    }
    ctx.drawImage(image, 0, 0);
    return canvas;
  }

  // 用浏览器原生截图（captureVisibleTab）逐屏截取；截取前隐藏所有 frame（含顶层页面）
  // 里的 fixed/sticky 元素（顶部标题栏、右侧目录栏等页面框架），从而只保留题目内容。
  // 每屏作为一张独立图片返回，不经过 canvas 渲染，不受画布污染影响。
  // 找到真正的滚动容器：优先 window/document，其次内部 overflow 容器；
  // 当前 frame 不可滚动时再尝试顶层页面。返回 { scrollTop, scrollTo, clientHeight, scrollHeight }。
  function findScrollTarget() {
    const searchInWindow = (win) => {
      const doc = win.document;
      const scrollingEl = doc.scrollingElement || doc.documentElement;
      if (scrollingEl.scrollHeight > scrollingEl.clientHeight + 1) {
        return {
          scrollTop: () => scrollingEl.scrollTop,
          scrollTo: (y) => {
            scrollingEl.scrollTop = y;
            win.scrollTo(0, y);
          },
          clientHeight: scrollingEl.clientHeight,
          scrollHeight: scrollingEl.scrollHeight
        };
      }

      let best = null;
      for (const el of doc.querySelectorAll("div, section, ul, main, article")) {
        if (el.scrollHeight <= el.clientHeight + 2) {
          continue;
        }
        const overflowY = win.getComputedStyle(el).overflowY;
        if (overflowY !== "auto" && overflowY !== "scroll" && overflowY !== "overlay") {
          continue;
        }
        if (!best || el.scrollHeight > best.scrollHeight) {
          best = el;
        }
      }
      if (best) {
        return {
          scrollTop: () => best.scrollTop,
          scrollTo: (y) => {
            best.scrollTop = y;
          },
          clientHeight: best.clientHeight,
          scrollHeight: best.scrollHeight
        };
      }
      return null;
    };

    const target = searchInWindow(window);
    if (target) {
      return target;
    }
    try {
      const top = window.top || window;
      if (top !== window) {
        return searchInWindow(top);
      }
    } catch {
      // 跨域 iframe 无法访问顶层。
    }
    return null;
  }

  async function captureNativeScreens() {
    // 隐藏本帧的固定元素，并通知所有帧（含顶层页面）一起隐藏。
    fixedHiddenForCapture = hideFixedElements();
    safeSendMessage({ type: "cx:request-hide-fixed" });
    await wait(300);

    const screens = [];
    let captureFailed = false;
    const pushScreen = async (dataUrl) => {
      if (!dataUrl) {
        return false;
      }
      const image = await loadImage(dataUrl);
      if (!image) {
        return false;
      }
      const canvas = imageToCanvas(image);
      if (!canvas) {
        return false;
      }
      screens.push(canvas);
      return true;
    };

    const target = findScrollTarget();
    const originalY = target ? target.scrollTop() : 0;

    try {
      if (!target) {
        const ok = await pushScreen(await captureVisibleTabNow());
        return ok ? screens : [];
      }

      // 先重置到顶部，确保从第一题开始截（避免从页面底部开始导致漏掉前面的题）。
      target.scrollTo(0);
      await wait(600);

      const overlap = Math.min(60, Math.floor(target.clientHeight * 0.1));
      const step = Math.max(1, target.clientHeight - overlap);
      let y = 0;
      let prevTop = -1;

      for (let i = 0; i < 80; i += 1) {
        target.scrollTo(y);
        await wait(800);

        const curTop = target.scrollTop();
        if (!(await pushScreen(await captureVisibleTabNow()))) {
          captureFailed = true;
          break;
        }

        // 滚动没生效（位置没变且未到底）→ 停止，避免反复截同一屏。
        if (curTop === prevTop && curTop + target.clientHeight < target.scrollHeight - 1) {
          break;
        }
        prevTop = curTop;

        if (curTop + target.clientHeight >= target.scrollHeight - 1) {
          break;
        }

        const nextY = Math.min(curTop + step, target.scrollHeight - target.clientHeight);
        if (nextY <= curTop + 1) {
          break;
        }
        y = nextY;
      }
      // 少一屏就可能导致题目残缺，宁可整批回退，也不把半套截图当成成功。
      return captureFailed ? [] : screens;
    } finally {
      target?.scrollTo(originalY);
      restoreElements(fixedHiddenForCapture);
      fixedHiddenForCapture = [];
      safeSendMessage({ type: "cx:request-restore-fixed" });
    }
  }

  function canvasToDataUrl(canvas) {
    try {
      return canvas.toDataURL("image/png");
    } catch {
      return null;
    }
  }

  function canvasToBlob(canvas) {
    return new Promise((resolve) => {
      try {
        canvas.toBlob((result) => resolve(result), "image/png");
      } catch {
        resolve(null);
      }
    });
  }

  async function fetchImageAsDataUrl(url) {
    const result = await sendMessageForResult({ type: "cx:fetch-image", url });
    return typeof result === "string" && result.startsWith("data:") ? result : null;
  }

  // 把页面里的跨域图片通过后台（拥有 <all_urls> 权限）抓取并内联为 data URL，
  // 从根本上消除画布污染；返回还原函数。
  async function inlineCrossOriginImages() {
    const restores = [];
    let imgs = [];
    try {
      imgs = Array.from(document.querySelectorAll("img"));
    } catch {
      return () => {};
    }
    for (const img of imgs) {
      try {
        const src = img.currentSrc || img.getAttribute("src") || "";
        if (!src || !isCrossOriginUrl(src)) {
          continue;
        }
        const dataUrl = await fetchImageAsDataUrl(src);
        if (dataUrl) {
          restores.push({
            img,
            src: img.getAttribute("src"),
            srcset: img.getAttribute("srcset")
          });
          img.removeAttribute("srcset");
          img.setAttribute("src", dataUrl);
        }
      } catch {
        // 单张失败不影响整体
      }
    }
    return () => {
      for (const item of restores) {
        try {
          if (item.srcset != null) {
            item.img.setAttribute("srcset", item.srcset);
          } else {
            item.img.removeAttribute("srcset");
          }
          if (item.src != null) {
            item.img.setAttribute("src", item.src);
          } else {
            item.img.removeAttribute("src");
          }
        } catch {
          // ignore
        }
      }
    };
  }

  async function captureWithHtml2canvas(target, width, height) {
    const html2canvas = globalThis.html2canvas || window.html2canvas || self.html2canvas;
    if (typeof html2canvas !== "function") {
      lastHtml2canvasError = "html2canvas 未加载";
      return null;
    }
    const MAX_DIM = 30000;
    let scale = Math.min(2, 2400 / Math.max(1, width));
    if (height * scale > MAX_DIM) {
      scale = Math.max(0.5, MAX_DIM / height);
    }
    const options = {
      scale,
      useCORS: true,
      allowTaint: false,
      backgroundColor: "#ffffff",
      logging: false,
      imageTimeout: 20000,
      windowWidth: width,
      windowHeight: height,
      width,
      height,
      x: 0,
      y: 0,
      scrollX: 0,
      scrollY: 0,
      onclone: sanitizeCloneForCapture,
      ignoreElements: shouldIgnoreElement
    };
    const attempts = [
      { useCORS: true, allowTaint: false },
      { foreignObjectRendering: true, useCORS: true, allowTaint: false }
    ];

    const restoreImages = await inlineCrossOriginImages();
    try {
      let lastError = null;
      for (const attempt of attempts) {
        try {
          return await html2canvas(target, { ...options, ...attempt });
        } catch (error) {
          lastError = error;
        }
      }
      lastHtml2canvasError = lastError
        ? String(lastError.message || lastError)
        : "渲染失败";
      return null;
    } finally {
      restoreImages();
    }
  }

  async function waitForQuizToSettle(initialQuiz) {
    let settledQuiz = initialQuiz;
    let settledSignature = buildQuizContentSignature(initialQuiz);
    let stableSince = Date.now();

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await wait(450);
      const freshQuiz = detectQuiz();
      if (!freshQuiz) {
        continue;
      }
      const freshSignature = buildQuizContentSignature(freshQuiz);
      if (freshSignature !== settledSignature) {
        settledQuiz = freshQuiz;
        settledSignature = freshSignature;
        stableSince = Date.now();
        continue;
      }
      if (Date.now() - stableSince >= 600) {
        return { quiz: settledQuiz, signature: settledSignature };
      }
    }
    return { quiz: settledQuiz, signature: settledSignature };
  }

  async function captureQuizImage(initialQuiz) {
    if (quizCaptureInProgress) {
      return false;
    }

    let quiz = initialQuiz;
    const isDocumentTarget =
      !quiz.container ||
      quiz.container === document.body ||
      quiz.container === document.documentElement;
    const target = isDocumentTarget ? document.documentElement : quiz.container;

    const width = Math.max(
      target.scrollWidth || 0,
      target.clientWidth || 0,
      document.documentElement.clientWidth || 0
    );
    const height = Math.max(
      target.scrollHeight || 0,
      target.clientHeight || 0,
      document.documentElement.clientHeight || 0
    );
    if (width <= 0 || height <= 0) {
      return false;
    }

    quizCaptureInProgress = true;
    try {
      const settled = await waitForQuizToSettle(initialQuiz);
      quiz = settled.quiz;
      quizSignature = settled.signature;
      const qnum = quiz.count === 1 ? extractQuestionNumber(quiz) : null;
      reportStatus(
        `检测到${quiz.label}${qnum ? `（第 ${qnum} 题）` : ""}，正在截图${
          quiz.count > 0 ? ` ${quiz.count} 道题目` : ""
        }…`,
        "wait"
      );

      // 优先用浏览器原生截图（顶层页面与 iframe 内都可用；不经过 canvas，永不污染）；
      // 失败时回退到 html2canvas。
      let canvases = await captureNativeScreens();
      if (!canvases || canvases.length === 0) {
        const fallback = await captureWithHtml2canvas(target, width, height);
        canvases = fallback ? [fallback] : [];
      }

      if (canvases.length === 0) {
        const nativeHint = lastNativeCaptureError
          ? `原生截屏：${lastNativeCaptureError}`
          : "原生截屏：无返回";
        const renderHint = lastHtml2canvasError
          ? `渲染：${lastHtml2canvasError}`
          : "渲染：未知错误";
        reportStatus(`答题截图失败（${nativeHint}｜${renderHint}）`, "wait");
        return false;
      }

      const folder = quizFolder(quiz);
      const screenCount = canvases.length;
      const captureStamp = buildScreenshotStamp();
      let savedAny = false;
      for (let i = 0; i < canvases.length; i += 1) {
        const blob = await canvasToBlob(canvases[i]);
        if (!blob || blob.size === 0) {
          continue;
        }
        const filename = buildQuizFilename(quiz, i + 1, screenCount, captureStamp);
        const ok = await saveQuizImage(blob, filename, folder);
        savedAny = savedAny || ok;
      }

      if (savedAny) {
        reportStatus(
          screenCount > 1
            ? `已保存 ${screenCount} 张答题截图到「${folder}」`
            : `已保存答题截图到「${folder}」`,
          "success"
        );
        if (quiz.isExam) {
          const examMode = getExamScreenshotMode(quiz);
          if (examMode === "per-question") {
            startExamManualNextPrompt(quiz);
          } else if (examMode === "full-preview") {
            reportStatus("已选择整卷预览模式，请手动进入整卷预览后继续截图", "info");
          }
        } else {
          // 非考试答题：截图完成后自动进入下一节。
          triggerAdvance("答题截图完成", settings.nextDelaySec * 1000, false);
        }
      } else {
        reportStatus("答题截图已生成，但下载被浏览器拦截", "wait");
      }
      return savedAny;
    } catch (error) {
      reportStatus(`答题截图失败：${error?.message || "未知错误"}`, "wait");
      return false;
    } finally {
      quizCaptureInProgress = false;
    }
  }

  function maybeCaptureQuiz() {
    const quiz = detectQuiz();
    if (!quiz || !quiz.container || quizCaptureInProgress) {
      return;
    }

    const signature = buildQuizContentSignature(quiz);
    if (signature === quizSignature) {
      // 同一道题：仅在上次失败且冷却结束后重试
      if (
        signature === quizFailedSignature &&
        Date.now() - quizLastFailureAt >= 15000
      ) {
        quizFailedSignature = "";
        quizLastFailureAt = 0;
      } else {
        return;
      }
    }

    quizSignature = signature;
    captureQuizImage(quiz).then((ok) => {
      if (!ok) {
        quizFailedSignature = quizSignature || signature;
        quizLastFailureAt = Date.now();
      } else {
        quizFailedSignature = "";
        quizLastFailureAt = 0;
      }
    });
  }

  function startExamManualNextPrompt(quiz) {
    const signature = buildQuizContentSignature(quiz);

    if (isLastExamQuestion(quiz)) {
      if (examLastQuestionNoticeSignature !== signature) {
        examLastQuestionNoticeSignature = signature;
        reportStatus("最后一题截图完成，请手动检查并提交试卷", "success");
      }
      return;
    }

    reportStatus("本题截图已保存，请手动点击“下一题”", "wait");
  }

  function updatePanel() {
    if (!panelRoot || !panelStatus || !panelToggle) {
      return;
    }

    panelToggle.textContent = settings.enabled ? "暂停助手" : "启动助手";
    panelToggle.classList.toggle("is-paused", !settings.enabled);
    if (!settings.enabled) {
      panelStatus.textContent = "助手已暂停";
      panelStatus.dataset.tone = "wait";
    }
  }

  function removePanel() {
    document.getElementById("cx-auto-player-host")?.remove();
    panelRoot = null;
    panelStatus = null;
    panelToggle = null;
  }

  function showPanelStatus(text, tone) {
    if (!isTopFrame) {
      return;
    }
    if (!panelStatus || !settings.showPanel) {
      return;
    }

    panelStatus.textContent = text || "正在等待课程视频";
    panelStatus.dataset.tone = tone || "info";
    updatePanel();
  }

  function createPanel() {
    if (!isTopFrame || !settings.showPanel || document.getElementById("cx-auto-player-host")) {
      return;
    }

    const host = document.createElement("div");
    host.id = "cx-auto-player-host";
    host.style.position = "fixed";
    host.style.left = "16px";
    host.style.bottom = "16px";
    host.style.zIndex = "2147483647";

    panelRoot = host.attachShadow({ mode: "open" });
    panelRoot.innerHTML = `
      <style>
        :host { all: initial; }
        .panel {
          width: 250px;
          box-sizing: border-box;
          padding: 12px 13px;
          border: 1px solid rgba(29, 78, 216, .18);
          border-radius: 12px;
          background: rgba(255, 255, 255, .97);
          box-shadow: 0 8px 28px rgba(15, 23, 42, .18);
          color: #172033;
          font: 13px/1.45 "Microsoft YaHei", "PingFang SC", sans-serif;
          backdrop-filter: blur(8px);
        }
        .head {
          display: flex;
          align-items: center;
          gap: 7px;
          margin-bottom: 7px;
          font-weight: 700;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #246bfd;
          box-shadow: 0 0 0 4px rgba(36, 107, 253, .12);
        }
        .status {
          min-height: 38px;
          color: #4b5567;
        }
        .status[data-tone="success"] { color: #16803c; }
        .status[data-tone="wait"] { color: #a15c00; }
        .status[data-tone="playing"] { color: #1859c9; }
        .actions {
          display: flex;
          justify-content: flex-end;
          margin-top: 8px;
        }
        button {
          appearance: none;
          border: 0;
          border-radius: 7px;
          padding: 6px 10px;
          background: #246bfd;
          color: white;
          cursor: pointer;
          font: inherit;
        }
        button.is-paused {
          background: #e9eef9;
          color: #264365;
        }
        button:hover { filter: brightness(.96); }
      </style>
      <div class="panel">
        <div class="head"><span class="dot"></span><span>超星自动播放助手</span></div>
        <div class="status" data-tone="info">助手已启动，等待课程视频</div>
        <div class="actions"><button type="button">暂停助手</button></div>
      </div>
    `;

    panelStatus = panelRoot.querySelector(".status");
    panelToggle = panelRoot.querySelector("button");
    panelToggle.addEventListener("click", () => {
      settings.enabled = !settings.enabled;
      saveSettings({ enabled: settings.enabled });
      updatePanel();
      if (settings.enabled) {
        showPanelStatus("助手已启动，正在查找视频", "info");
        rescan();
      }
    });

    document.documentElement.appendChild(host);
    updatePanel();
  }

  function start() {
    if (scanTimer) {
      clearInterval(scanTimer);
    }

    rescan();
    safeSendMessage({ type: "cx:request-video-state" });
    scanTimer = window.setInterval(rescan, 2000);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        ensurePlaying();
      }
    });

    window.addEventListener("focus", () => {
      ensurePlaying();
    });
  }

  function applySettings(nextSettings) {
    const wasEnabled = settings.enabled;
    const previousExamCaptureMode = settings.examCaptureMode;
    settings = normalizeSettings(nextSettings);
    if (settings.examCaptureMode !== previousExamCaptureMode) {
      examLastQuestionNoticeSignature = "";
    }

    if (isTopFrame && settings.showPanel) {
      createPanel();
    } else if (isTopFrame) {
      removePanel();
    }
    updatePanel();

    if (settings.enabled) {
      if (!wasEnabled) {
        resetAdvanceState();
        reportStatus("自动播放已启动", "info");
      }
      rescan();
    } else {
      resetAdvanceState();
      reportStatus("自动播放已暂停", "wait");
    }
  }

  getStoredSettings()
    .then((stored) => {
      applySettings(stored);
    })
    .catch(() => {
      applySettings(DEFAULTS);
    })
    .finally(() => {
      start();
    });

  extensionApi.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") {
      return;
    }

    const nextSettings = { ...settings };
    let hasRelevantChange = false;
    for (const key of Object.keys(DEFAULTS)) {
      if (changes[key]) {
        nextSettings[key] = changes[key].newValue;
        hasRelevantChange = true;
      }
    }

    if (hasRelevantChange) {
      applySettings(nextSettings);
    }
  });

  extensionApi.runtime.onMessage.addListener((message) => {
    if (!message || typeof message.type !== "string") {
      return;
    }

    if (message.type === "cx:do-advance") {
      // The message comes from the video frame. Use this frame's own signature
      // so retries and duplicate-click protection refer to the same document.
      clickNextLesson({
        signature: makeSignature(),
        reason: "视频任务处理完成",
        allowIncompletePrompt: message.allowIncompletePrompt === true
      });
      return;
    }

    if (message.type === "cx:video-state") {
      const locallyHasVideo =
        !!findVideo() || hasVideoContent() || isVideoTaskComplete();
      videoDetectedInTab = message.hasVideo === true || locallyHasVideo;
      videoTaskCompleteInTab = message.taskComplete === true;
      videoStateUpdatedAt = Number.isFinite(message.updatedAt)
        ? message.updatedAt
        : Date.now();
      if (videoDetectedInTab) {
        videoDetectionReportedFor = videoDetectionReportedFor || makeSignature();
      }
      if (videoTaskCompleteInTab) {
        taskCompletionReportedFor = taskCompletionReportedFor || makeSignature();
      }
      rescan();
      return;
    }

    if (message.type === "cx:rescan") {
      rescan();
      if (boundVideo) {
        ensurePlaying("收到手动重试，正在继续播放");
      }
      return;
    }

    if (message.type === "cx:do-hide-fixed") {
      if (fixedHiddenForCapture.length === 0) {
        fixedHiddenForCapture = hideFixedElements();
      }
      return;
    }

    if (message.type === "cx:do-restore-fixed") {
      restoreElements(fixedHiddenForCapture);
      fixedHiddenForCapture = [];
      return;
    }

    if (message.type === "cx:show-status" && isTopFrame) {
      showPanelStatus(message.text, message.tone);
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", createPanel, { once: true });
  } else {
    createPanel();
  }
})();

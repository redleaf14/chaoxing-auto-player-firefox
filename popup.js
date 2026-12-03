"use strict";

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

const fields = {
  enabled: document.querySelector("#enabled"),
  nextDelaySec: document.querySelector("#nextDelaySec"),
  resumePaused: document.querySelector("#resumePaused"),
  muteFallback: document.querySelector("#muteFallback"),
  maxSpeed: document.querySelector("#maxSpeed"),
  showPanel: document.querySelector("#showPanel"),
  captureQuiz: document.querySelector("#captureQuiz"),
  examCaptureMode: document.querySelector("#examCaptureMode")
};

const status = document.querySelector("#status");

function render(settings) {
  fields.enabled.checked = settings.enabled !== false;
  fields.nextDelaySec.value = String(
    Math.min(30, Math.max(1, Number(settings.nextDelaySec) || DEFAULTS.nextDelaySec))
  );
  fields.resumePaused.checked = settings.resumePaused !== false;
  fields.muteFallback.checked = settings.muteFallback !== false;
  fields.maxSpeed.checked = settings.maxSpeed !== false;
  fields.showPanel.checked = settings.showPanel !== false;
  fields.captureQuiz.checked = settings.captureQuiz !== false;
  fields.examCaptureMode.value =
    settings.examCaptureMode === "per-question" ? "per-question" : "preview";
}

function readFields() {
  return {
    enabled: fields.enabled.checked,
    nextDelaySec: Math.min(
      30,
      Math.max(1, Number.parseInt(fields.nextDelaySec.value, 10) || DEFAULTS.nextDelaySec)
    ),
    resumePaused: fields.resumePaused.checked,
    muteFallback: fields.muteFallback.checked,
    maxSpeed: fields.maxSpeed.checked,
    showPanel: fields.showPanel.checked,
    captureQuiz: fields.captureQuiz.checked,
    examCaptureMode:
      fields.examCaptureMode.value === "per-question" ? "per-question" : "preview"
  };
}

function save() {
  const settings = readFields();
  extensionApi.storage.local.set(settings).then(() => {
    status.textContent = "设置已保存";
  });
}

extensionApi.storage.local.get(DEFAULTS).then(render);

for (const field of Object.values(fields)) {
  field.addEventListener("input", save);
  field.addEventListener("change", save);
}

document.querySelector("#retry").addEventListener("click", () => {
  extensionApi.runtime.sendMessage({ type: "cx:retry" });
  status.textContent = "已通知当前课程页面重新检测";
});

document.querySelector("#defaults").addEventListener("click", () => {
  extensionApi.storage.local.set(DEFAULTS).then(() => {
    render(DEFAULTS);
    status.textContent = "已恢复默认设置";
  });
});

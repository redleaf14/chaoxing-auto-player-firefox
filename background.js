"use strict";

const extensionApi = globalThis.browser ?? globalThis.chrome;
const tabVideoStates = new Map();

function sendToAllFrames(tabId, message) {
  if (typeof tabId !== "number") {
    return;
  }

  try {
    const result = extensionApi.tabs.sendMessage(tabId, message);
    if (result && typeof result.catch === "function") {
      result.catch(() => {
        // Frames may be unloading, or the tab may have navigated away.
      });
    }
  } catch {
    // The tab may no longer be available.
  }
}

function getVideoState(tabId) {
  return tabVideoStates.get(tabId) || {
    hasVideo: false,
    taskComplete: false,
    signature: "",
    updatedAt: 0
  };
}

function broadcastVideoState(tabId) {
  sendToAllFrames(tabId, {
    type: "cx:video-state",
    ...getVideoState(tabId)
  });
}

function sanitizeQuizFilename(name) {
  const base = String(name || "")
    .replace(/[\\/:*?"<>|\r\n\t]/g, "")
    .trim();
  return base || "quiz_capture.png";
}

function sanitizeQuizFolder(folder) {
  const base = String(folder || "")
    .replace(/[\\:*?"<>|\r\n\t]/g, "")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .trim();
  return base || "其他";
}

function startDownload(url, filename) {
  return new Promise((resolve) => {
    const options = {
      url,
      filename: `超星答题截图/${filename}`,
      saveAs: false,
      conflictAction: "uniquify"
    };
    try {
      if (extensionApi === globalThis.browser) {
        extensionApi.downloads
          .download(options)
          .then(
            (id) => resolve(Number.isInteger(id) ? true : !!id),
            () => resolve(false)
          );
      } else {
        extensionApi.downloads.download(options, (id) => {
          if (extensionApi.runtime.lastError) {
            resolve(false);
          } else {
            resolve(Number.isInteger(id) ? true : !!id);
          }
        });
      }
    } catch {
      resolve(false);
    }
  });
}

function startDownloadBlob(blob, subpath) {
  return new Promise((resolve) => {
    let objectUrl = null;
    try {
      objectUrl = URL.createObjectURL(blob);
    } catch {
      objectUrl = null;
    }
    if (!objectUrl) {
      // 某些环境不支持 createObjectURL，退回到 data URL。
      blobToDataUrl(blob).then((dataUrl) => {
        resolve(dataUrl ? startDownload(dataUrl, subpath) : false);
      });
      return;
    }
    startDownload(objectUrl, subpath).then((ok) => {
      // 延迟回收 blob URL，确保浏览器已完成读取。
      setTimeout(() => {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // ignore
        }
      }, 60000);
      resolve(ok);
    });
  });
}

function handleSaveQuizImage(message) {
  if (!extensionApi.downloads?.download) {
    return Promise.resolve(false);
  }

  const folder = sanitizeQuizFolder(message.folder);
  const filename = sanitizeQuizFilename(message.filename);
  const subpath = `${folder}/${filename}`;

  const blob = message?.blob;
  const dataUrl = message?.dataUrl;
  if (blob) {
    return startDownloadBlob(blob, subpath);
  }
  if (dataUrl) {
    return startDownload(dataUrl, subpath);
  }
  return Promise.resolve(false);
}

function blobToDataUrl(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

function fetchImageAsDataUrl(url) {
  if (!url || typeof url !== "string") {
    return Promise.resolve(null);
  }
  return fetch(url, { credentials: "include" })
    .then((res) => (res && res.ok ? res.blob() : null))
    .then((blob) => (blob ? blobToDataUrl(blob) : null))
    .catch(() => null);
}

function captureTab(tabId, windowId) {
  return new Promise((resolve) => {
    const fail = (error) =>
      resolve({ ok: false, error: String(error?.message || error || "unknown") });

    const doCapture = () => {
      try {
        if (!extensionApi.tabs?.captureVisibleTab) {
          resolve({ ok: false, error: "captureVisibleTab 不可用" });
          return;
        }
        if (extensionApi === globalThis.browser) {
          extensionApi.tabs
            .captureVisibleTab(windowId, { format: "png" })
            .then(
              (dataUrl) => resolve({ ok: !!dataUrl, dataUrl: dataUrl || undefined }),
              fail
            );
        } else {
          extensionApi.tabs.captureVisibleTab(windowId, { format: "png" }, (dataUrl) => {
            if (extensionApi.runtime.lastError) {
              fail(extensionApi.runtime.lastError);
            } else {
              resolve({ ok: !!dataUrl, dataUrl: dataUrl || undefined });
            }
          });
        }
      } catch (error) {
        fail(error);
      }
    };

    // 先确认是否已授予 <all_urls> 权限，否则给出明确提示。
    if (extensionApi.permissions?.contains) {
      extensionApi.permissions
        .contains({ origins: ["<all_urls>"] })
        .then((has) => {
          if (has) {
            doCapture();
          } else {
            resolve({
              ok: false,
              error: "缺少「访问所有网站数据」权限，请在扩展管理页移除后重新载入并授权"
            });
          }
        })
        .catch(() => doCapture());
    } else {
      doCapture();
    }
  });
}

extensionApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return;
  }

  if (message.type === "cx:save-quiz-image") {
    const promise = handleSaveQuizImage(message);
    if (extensionApi === globalThis.browser) {
      return promise;
    }
    promise.then((ok) => {
      if (typeof sendResponse === "function") {
        sendResponse(ok);
      }
    });
    return true;
  }

  if (message.type === "cx:capture-tab") {
    const promise = captureTab(sender.tab?.id, sender.tab?.windowId);
    if (extensionApi === globalThis.browser) {
      return promise;
    }
    promise.then((result) => {
      if (typeof sendResponse === "function") {
        sendResponse(result);
      }
    });
    return true;
  }

  if (message.type === "cx:fetch-image") {
    const promise = fetchImageAsDataUrl(message.url);
    if (extensionApi === globalThis.browser) {
      return promise;
    }
    promise.then((dataUrl) => {
      if (typeof sendResponse === "function") {
        sendResponse(dataUrl);
      }
    });
    return true;
  }

  if (message.type === "cx:request-hide-fixed") {
    sendToAllFrames(sender.tab?.id, { type: "cx:do-hide-fixed" });
    return;
  }

  if (message.type === "cx:request-restore-fixed") {
    sendToAllFrames(sender.tab?.id, { type: "cx:do-restore-fixed" });
    return;
  }

  if (message.type === "cx:advance-request") {
    sendToAllFrames(sender.tab?.id, {
      type: "cx:do-advance",
      signature: message.signature || "",
      allowIncompletePrompt: message.allowIncompletePrompt === true
    });
    return;
  }

  if (message.type === "cx:video-detected") {
    const tabId = sender.tab?.id;
    if (typeof tabId === "number") {
      const previous = getVideoState(tabId);
      tabVideoStates.set(tabId, {
        hasVideo: true,
        taskComplete: previous.taskComplete,
        signature: message.signature || previous.signature || "",
        updatedAt: Date.now()
      });
      broadcastVideoState(tabId);
    }
    return;
  }

  if (message.type === "cx:video-task-complete") {
    const tabId = sender.tab?.id;
    if (typeof tabId === "number") {
      tabVideoStates.set(tabId, {
        hasVideo: true,
        taskComplete: true,
        signature: message.signature || getVideoState(tabId).signature || "",
        updatedAt: Date.now()
      });
      broadcastVideoState(tabId);
    }
    return;
  }

  if (message.type === "cx:request-video-state") {
    broadcastVideoState(sender.tab?.id);
    return;
  }

  if (message.type === "cx:status") {
    sendToAllFrames(sender.tab?.id, {
      type: "cx:show-status",
      text: message.text || "",
      tone: message.tone || "info"
    });
    return;
  }

  if (message.type === "cx:retry") {
    extensionApi.tabs
      .query({ active: true, currentWindow: true })
      .then((tabs) => {
        sendToAllFrames(tabs[0]?.id, { type: "cx:rescan" });
      })
      .catch(() => {});
  }
});

extensionApi.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" || changeInfo.url) {
    tabVideoStates.delete(tabId);
  }
});

extensionApi.tabs.onRemoved.addListener((tabId) => {
  tabVideoStates.delete(tabId);
});

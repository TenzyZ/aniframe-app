import { listen } from "@tauri-apps/api/event";
import { version as APP_VERSION } from "../package.json";
import "@fontsource/zen-kaku-gothic-new/latin-500.css";
import "@fontsource/zen-kaku-gothic-new/latin-700.css";

interface SplashProgressPayload {
  progress?: number;
  label?: string;
  fadeOut?: boolean;
}

const rootEl = document.getElementById("splash-root");
const statusEl = document.getElementById("splash-status");
const fillEl = document.getElementById("splash-progress-fill");

const versionEl = document.getElementById("splash-version");

if (versionEl) {
  versionEl.textContent = APP_VERSION;
}

let currentProgress = 20;

function applyProgress(payload: SplashProgressPayload | null | undefined): void {
  if (!payload) return;

  if (typeof payload.progress === "number" && Number.isFinite(payload.progress)) {
    const clamped = Math.max(currentProgress, Math.min(100, payload.progress));
    currentProgress = clamped;
    if (fillEl) {
      fillEl.style.width = `${clamped}%`;
    }
  }

  if (typeof payload.label === "string" && payload.label.length > 0 && statusEl) {
    statusEl.textContent = payload.label;
  }

  if (payload.fadeOut || currentProgress >= 100) {
    if (fillEl) {
      fillEl.style.width = "100%";
    }
    if (rootEl) {
      rootEl.classList.add("is-fading");
    }
  }
}

void listen<SplashProgressPayload>("splash-progress", (event) => {
  applyProgress(event.payload);
}).catch(() => {
  // Ignore when previewed outside the Tauri desktop runtime
});

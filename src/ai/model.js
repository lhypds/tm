import { useSyncExternalStore } from "react";

// The model Claude Code is run with, picked beside every prompt box (see PromptTools): one choice for
// all of them, kept in this browser, and sent with each request that starts a run or goes on with
// one (see api.js). "" is Claude Code's own default (the --model the run's machine is set to).
export const MODELS = [
  { value: "claude-fable-5-2", label: "Fable 5.2" },
  { value: "claude-opus-5-5", label: "Opus 5.5" },
  { value: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { value: "claude-haiku-5-5", label: "Haiku 5.5" },
];

const KEY = "tm.model";
const listeners = new Set();

const read = () => {
  try {
    return localStorage.getItem(KEY) || "";
  } catch {
    return "";
  }
};

let current = read();

export const getModel = () => current;

export const setModel = (model) => {
  current = model || "";
  try {
    if (current) localStorage.setItem(KEY, current);
    else localStorage.removeItem(KEY);
  } catch {
    /* not kept: it holds for this page still */
  }
  for (const fn of listeners) fn();
};

const subscribe = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

// Picked in another tab: this one follows.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    current = read();
    for (const fn of listeners) fn();
  });
}

export const useModel = () => [useSyncExternalStore(subscribe, getModel), setModel];

// The model for a request's body: { model } when one is picked, nothing for the default.
export const withModel = () => (current ? { model: current } : {});

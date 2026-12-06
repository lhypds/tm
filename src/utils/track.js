// Usage tracking: reports what happens in the app to gift (POST /track).
const TRACK_URL = "https://gift.gcc3.com/track";
const APP = "tm";

// The route's kind only ("/", "/o", "/w"): the rest of a path here is the names of an origin, a
// work and a repository, which are the user's and are not reported.
const routeKind = () => `/${location.pathname.split("/")[1] || ""}`;

export function track(action, info) {
  try {
    const body = JSON.stringify({
      app: APP,
      action,
      info: { host: location.host, path: routeKind(), ...info },
    });
    if (navigator.sendBeacon && navigator.sendBeacon(TRACK_URL, body)) return;
    fetch(TRACK_URL, { method: "POST", body, keepalive: true }).catch(() => {});
  } catch {
    // Tracking never gets in the app's way.
  }
}

// For the end of a request's promise: reports the action once the server has done it, and passes
// the answer on untouched.
export const tracked = (action, info) => (answer) => {
  track(action, info);
  return answer;
};

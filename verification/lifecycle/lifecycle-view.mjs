export const title = "Copilot Fusion ACP 0.5.3: first prompt and reconnect";

export function state({ s }) {
  if (s.sentAfterCancel && s.lostHistoryRecreated) return "Prompt sent after Cancel; missing history replaced";
  if (s.sentAfterCancel) return "Prompt sent after Cancel";
  if (s.lostHistoryRecreated) return "Missing history replaced with an empty session";
  const phases = {
    closed: s.disk === "none" ? "No session yet" : "Session closed",
    idle: s.used ? "Session has run a prompt" : "Session has not run a prompt",
    checking: "Preparing to send",
    writing: "Saving first-prompt marker",
    ready: s.disk === "prompted" ? "Marker saved" : "Marker write failed",
    running: "Waiting for Copilot",
    draining: "Delivering reply",
    loading: "Reopening session",
  };
  return [
    phases[s.phase],
    ...(s.closing ? ["close requested"] : s.cancelled ? ["cancelled"] : []),
  ].join(", ");
}

export function step(action) {
  return ({
    NewSession: "Create a session",
    StartPrompt: "Submit a prompt",
    WaitForFirstWrite: "Record the first prompt",
    WriteSucceeds: "Record saved",
    WriteFails: "Record not saved; prompt refused",
    Send: "Send to Copilot",
    Steer: "Steer the running turn",
    Cancel: "Cancel",
    RuntimeFinishes: "Copilot finishes",
    Finish: "Finish the turn",
    RequestClose: "Close",
    FinishClose: "Close finishes",
    StartLoad: "Reopen",
    LoadFound: "History restored",
    LoadMissingRecreates: "History missing; recreate",
    LoadMissingFails: "History missing; report error",
  })[action];
}

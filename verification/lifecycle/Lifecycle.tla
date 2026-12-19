---- MODULE Lifecycle ----
VARIABLE s

Init ==
  s = [phase |-> "closed", disk |-> "none", used |-> FALSE,
       closing |-> FALSE, cancelled |-> FALSE, preflightCancel |-> FALSE,
       sentAfterCancel |-> FALSE, lostHistoryRecreated |-> FALSE]

NewSession ==
  /\ s.phase = "closed" /\ s.disk = "none"
  /\ s' = [s EXCEPT !.phase = "idle", !.disk = "unprompted"]

StartPrompt ==
  /\ s.phase = "idle" /\ ~s.closing
  /\ s' = [s EXCEPT !.phase = "checking", !.cancelled = FALSE, !.preflightCancel = FALSE]

WaitForFirstWrite ==
  /\ s.phase = "checking" /\ ~s.cancelled /\ ~s.used
  /\ s' = [s EXCEPT !.phase = "writing"]

WriteSucceeds ==
  /\ s.phase = "writing"
  /\ s' = [s EXCEPT !.phase = "ready", !.disk = "prompted"]

WriteFails ==
  /\ s.phase = "writing"
  /\ s' = [s EXCEPT !.phase = "idle", !.cancelled = FALSE, !.preflightCancel = FALSE]

Send ==
  /\ (s.phase = "ready" /\ ~s.cancelled) \/ (s.phase = "checking" /\ ~s.cancelled /\ s.used)
  /\ s' = [s EXCEPT !.phase = "running", !.used = TRUE, !.sentAfterCancel = @ \/ s.cancelled]

Cancel ==
  /\ s.phase \in {"checking", "writing", "ready", "running", "draining"} /\ ~s.cancelled
  /\ s' = [s EXCEPT !.cancelled = TRUE, !.preflightCancel = s.phase = "checking"]

\* A prompt sent during a running turn steers it and goes to Copilot at once.
Steer ==
  /\ s.phase = "running" /\ ~s.cancelled /\ ~s.closing
  /\ s' = [s EXCEPT !.sentAfterCancel = @ \/ s.cancelled]

RuntimeFinishes ==
  /\ s.phase = "running" /\ ~s.cancelled
  /\ s' = [s EXCEPT !.phase = "draining"]

Finish ==
  /\ s.phase = "draining"
     \/ (s.phase = "checking" /\ s.preflightCancel)
     \/ (s.phase = "running" /\ s.cancelled)
     \/ (s.phase = "ready" /\ s.cancelled)
  /\ s' = [s EXCEPT !.phase = "idle", !.cancelled = FALSE, !.preflightCancel = FALSE,
                    !.disk = IF s.phase = "ready" /\ ~s.used THEN "unprompted" ELSE @]

RequestClose ==
  /\ s.phase \in {"idle", "checking", "writing", "ready", "running", "draining", "loading"}
  /\ ~s.closing
  /\ s' = [s EXCEPT !.closing = TRUE,
                    !.cancelled = @ \/ s.phase \in {"checking", "writing", "ready", "running", "draining"},
                    !.preflightCancel = @ \/ s.phase = "checking"]

FinishClose ==
  /\ s.phase = "idle" /\ s.closing
  /\ s' = [s EXCEPT !.phase = "closed", !.closing = FALSE]

StartLoad ==
  /\ s.phase = "closed" /\ s.disk # "none"
  /\ s' = [s EXCEPT !.phase = "loading"]

LoadFound ==
  /\ s.phase = "loading" /\ s.used
  /\ s' = [s EXCEPT !.phase = "idle"]

LoadMissingRecreates ==
  /\ s.phase = "loading" /\ s.disk = "unprompted"
  /\ s' = [s EXCEPT !.phase = "idle", !.lostHistoryRecreated = @ \/ s.used, !.used = FALSE]

LoadMissingFails ==
  /\ s.phase = "loading" /\ s.disk = "prompted"
  /\ s' = [s EXCEPT !.phase = "closed", !.closing = FALSE]

Next ==
  \/ NewSession \/ StartPrompt \/ WaitForFirstWrite \/ WriteSucceeds \/ WriteFails
  \/ Send \/ Steer \/ Cancel \/ RuntimeFinishes \/ Finish
  \/ RequestClose \/ FinishClose \/ StartLoad \/ LoadFound
  \/ LoadMissingRecreates \/ LoadMissingFails

NoSendAfterCancel == ~s.sentAfterCancel
NoSilentHistoryReplacement == ~s.lostHistoryRecreated
SentImpliesRecorded == s.used => s.disk = "prompted"
RecordMatchesHistory == (s.phase \in {"idle", "closed"} /\ s.disk # "none") => ((s.disk = "prompted") = s.used)
Spec == Init /\ [][Next]_s
====

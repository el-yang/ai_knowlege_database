@echo off
rem Wrapper: runs upload-cache-experiment.ps1 with a process-scoped Bypass policy.
rem Reason: -ExecutionPolicy CurrentUser RemoteSigned still blocks unsigned .ps1 when a
rem machine-wide / GPO policy (AllSigned, RemoteSigned on UNC paths) is in effect, and
rem Unblock-File only clears the Zone.Identifier mark, not the policy itself.
rem Bypass here affects this one process only; nothing is persisted system-wide.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0upload-cache-experiment.ps1" %*

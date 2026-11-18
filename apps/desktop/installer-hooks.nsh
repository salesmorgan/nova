; Tauri NSIS installer hooks: run with the user's blessing inside the
; installer process, so closing a running Nova here is safe and silent.
; Without this, a running instance keeps runtime DLLs (libvips, the
; sidecar) locked and every install over an existing copy fails with
; "Error opening file for writing".

!macro NSIS_HOOK_PREINSTALL
  ; Close a running Nova together with its child process tree (the
  ; bundled node sidecar holds the DLLs that get overwritten). Retry
  ; once after a short wait in case the first signal lands mid-shutdown.
  nsExec::ExecToLog 'taskkill /F /T /IM Nova.exe'
  Sleep 750
  nsExec::ExecToLog 'taskkill /F /T /IM Nova.exe'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::ExecToLog 'taskkill /F /T /IM Nova.exe'
  Sleep 750
!macroend

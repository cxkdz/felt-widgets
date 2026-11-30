Option Explicit
Dim fs, sh, root, nodePath, candidate, processEnv, command
Set fs = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
Set processEnv = sh.Environment("PROCESS")
root = fs.GetParentFolderName(WScript.ScriptFullName)
nodePath = ""
candidate = processEnv("FELT_NODE_EXE")
If candidate <> "" Then
  If fs.FileExists(candidate) Then nodePath = candidate
End If
If nodePath = "" Then
  candidate = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
  If fs.FileExists(candidate) Then nodePath = candidate
End If
If nodePath = "" Then
  candidate = sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\nodejs\node.exe"
  If fs.FileExists(candidate) Then nodePath = candidate
End If
If nodePath = "" Then
  MsgBox "Node.js was not found. Install Node.js or set FELT_NODE_EXE to node.exe, then start Felt Board again.", 16, "Felt Board"
  WScript.Quit 1
End If
processEnv.Remove "ELECTRON_RUN_AS_NODE"
sh.CurrentDirectory = root
command = Chr(34) & nodePath & Chr(34) & " " & Chr(34) & root & "\scripts\launch.cjs" & Chr(34) & " --no-sandbox"
sh.Run command, 0, False

' 让 start.bat 在完全隐藏的窗口里跑（无黑框、不占任务栏）
Set fso = CreateObject("Scripting.FileSystemObject")
bat = fso.BuildPath(fso.GetParentFolderName(WScript.ScriptFullName), "start.bat")
CreateObject("WScript.Shell").Run """" & bat & """", 0, False

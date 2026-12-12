// 바탕화면과 시작 메뉴에 "Multi Model Chat" 아이콘을 만든다(Windows). 아이콘을 누르면 scripts/app.mjs 가 앱 창을 연다.
//
//   npm run shortcut
//
// 저장소 폴더를 옮기거나 Node 를 다시 설치했으면 한 번 더 실행한다. 지우려면 아이콘 파일 두 개를 지우면 된다.
import { execFileSync } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const NAME = "Multi Model Chat";

if (process.platform !== "win32") {
  console.log("아이콘 만들기는 Windows 용입니다. macOS·Linux 에서는 npm run app 으로 앱 창을 엽니다.");
  process.exit(0);
}

const q = (text) => `'${text.replace(/'/g, "''")}'`;
const script = `
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$places = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))
foreach ($dir in $places) {
  $link = $shell.CreateShortcut((Join-Path $dir ${q(`${NAME}.lnk`)}))
  $link.TargetPath = ${q(process.execPath)}
  $link.Arguments = '"' + ${q(path.join(ROOT, "scripts", "app.mjs"))} + '" --shortcut'
  $link.WorkingDirectory = ${q(ROOT)}
  $link.IconLocation = ${q(path.join(ROOT, "scripts", "app.ico"))}
  $link.WindowStyle = 7
  $link.Description = ${q(NAME)}
  $link.Save()
  Write-Output (Join-Path $dir ${q(`${NAME}.lnk`)})
}
`;
const made = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
console.log("아이콘을 만들었습니다:");
for (const line of made.trim().split(/\r?\n/)) console.log(`  ${line}`);
console.log("처음 한 번은 npm run build 가 되어 있어야 합니다.");

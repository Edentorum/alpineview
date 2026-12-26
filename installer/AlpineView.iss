; Установщик AlpineView
; собирается ISCC.exe AlpineView.iss
; требует: dist\AlpineView.exe, icon.ico
; WebView2 в дистрибутив НЕ входит — при отсутствии компонента установщик
; предлагает скачать его по ссылке и установить.

#define AppName "AlpineView"
#define AppVersion "0.85"
#define AppExe "AlpineView.exe"

[Setup]
AppId={{8C3B7A14-6D2F-4E51-9B3A-2F7C5E1D9A64}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=AlpineView
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=..\dist
OutputBaseFilename=AlpineView-Setup-{#AppVersion}
SetupIconFile=..\icon.ico
UninstallDisplayIcon={app}\{#AppExe}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DisableDirPage=auto
DisableWelcomePage=no

[Languages]
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"

[Tasks]
Name: "desktopicon"; Description: "Создать ярлык на рабочем столе"; GroupDescription: "Ярлыки:"; Flags: checkedonce

[Files]
Source: "..\dist\{#AppExe}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\icon.ico"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"; IconFilename: "{app}\{#AppExe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; IconFilename: "{app}\{#AppExe}"; Tasks: desktopicon

[Registry]
; ассоциация проекта .avp — иконка программы
Root: HKCU; Subkey: "Software\Classes\.avp"; ValueType: string; ValueName: ""; ValueData: "AlpineView.Project"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\AlpineView.Project"; ValueType: string; ValueName: ""; ValueData: "Проект AlpineView"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\AlpineView.Project\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\{#AppExe},0"
Root: HKCU; Subkey: "Software\Classes\AlpineView.Project\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExe}"" ""%1"""

[Run]
Filename: "{app}\{#AppExe}"; Description: "Запустить {#AppName}"; Flags: nowait postinstall skipifsilent

[Code]
const
  WV2_GUID = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  WV2_URL  = 'https://go.microsoft.com/fwlink/?linkid=2124701';
  WV2_FILE = 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe';

var
  NeedWebView2: Boolean;
  WebView2Done: Boolean;

function SetEnvW(name, value: string): Boolean;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';

// обновление могло быть запущено из работающей программы (PyInstaller onefile):
// она передаёт дочерним процессам путь к своей временной папке _MEI, которая уже
// удалена. Убираем эти переменные, иначе новая копия не найдёт python312.dll
procedure ClearPythonEnv();
begin
  SetEnvW('_PYI_APPLICATION_HOME_DIR', '');
  SetEnvW('_PYI_ARCHIVE_FILE', '');
  SetEnvW('_PYI_PARENT_PROCESS_LEVEL', '');
  SetEnvW('_PYI_SPLASH_IPC', '');
  SetEnvW('_MEIPASS', '');
end;

function WebView2Installed(): Boolean;
var
  v: String;
begin
  Result := False;
  if RegQueryStringValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\' + WV2_GUID, 'pv', v) and (v <> '') and (v <> '0.0.0.0') then
  begin
    Result := True;
    exit;
  end;
  if RegQueryStringValue(HKLM, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WV2_GUID, 'pv', v) and (v <> '') and (v <> '0.0.0.0') then
  begin
    Result := True;
    exit;
  end;
  if RegQueryStringValue(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\' + WV2_GUID, 'pv', v) and (v <> '') and (v <> '0.0.0.0') then
  begin
    Result := True;
    exit;
  end;
end;

function WebView2Progress(const Url, FileName: String; const Progress, ProgressMax: Int64): Boolean;
begin
  if ProgressMax > 0 then
  begin
    WizardForm.ProgressGauge.Max := 1000;
    WizardForm.ProgressGauge.Position := (Progress * 1000) div ProgressMax;
    WizardForm.StatusLabel.Caption := Format('Скачивание компонента WebView2: %d %%', [(Progress * 100) div ProgressMax]);
  end
  else
    WizardForm.StatusLabel.Caption := 'Скачивание компонента WebView2…';
  Result := True;
end;

function ManualDownloadText(): String;
begin
  Result := 'Вы можете скачать файл ' + WV2_FILE + #13#10 +
            'по ссылке:' + #13#10 + WV2_URL + #13#10 + #13#10 +
            'установить его и снова запустить установку AlpineView.';
end;

function DownloadAndInstallWebView2(): Boolean;
var
  rc: Integer;
  setup: String;
begin
  Result := False;
  WizardForm.StatusLabel.Caption := 'Скачивание компонента WebView2…';
  try
    DownloadTemporaryFile(WV2_URL, WV2_FILE, '', @WebView2Progress);
  except
    MsgBox('Не удалось скачать компонент Microsoft Edge WebView2 Runtime.' + #13#10 +
           'Причина: ' + GetExceptionMessage + #13#10 + #13#10 + ManualDownloadText(),
           mbError, MB_OK);
    exit;
  end;

  setup := ExpandConstant('{tmp}\') + WV2_FILE;
  if not FileExists(setup) then
  begin
    MsgBox('Файл компонента не найден после скачивания.' + #13#10 + #13#10 + ManualDownloadText(), mbError, MB_OK);
    exit;
  end;

  WizardForm.ProgressGauge.Position := 0;
  WizardForm.StatusLabel.Caption := 'Установка компонента Microsoft Edge WebView2…';
  if IsAdmin then
    Exec(setup, '/silent /install', '', SW_SHOWNORMAL, ewWaitUntilTerminated, rc)
  else
    ShellExec('runas', setup, '/silent /install', '', SW_SHOWNORMAL, ewWaitUntilTerminated, rc);

  WebView2Done := True;

  if not WebView2Installed() then
  begin
    MsgBox('Компонент Microsoft Edge WebView2 Runtime не установился.' + #13#10 +
           'Без него программа AlpineView не сможет работать.' + #13#10 + #13#10 + ManualDownloadText(),
           mbError, MB_OK);
    exit;
  end;

  Result := True;
end;

function InitializeSetup(): Boolean;
begin
  NeedWebView2 := False;
  WebView2Done := False;
  Result := False;
  ClearPythonEnv();

  if WebView2Installed() then
  begin
    Result := True;
    exit;
  end;

  if MsgBox('Для работы AlpineView требуется компонент Microsoft Edge WebView2 Runtime.' + #13#10 +
            'В системе он не обнаружен.' + #13#10 + #13#10 +
            'Ссылка для скачивания:' + #13#10 + WV2_URL + #13#10 +
            'Имя файла: ' + WV2_FILE + #13#10 + #13#10 +
            'Скачать и установить компонент сейчас?',
            mbConfirmation, MB_YESNO) = IDYES then
  begin
    NeedWebView2 := True;
    Result := True;
  end
  else
  begin
    MsgBox('Без компонента Microsoft Edge WebView2 Runtime программа AlpineView не сможет функционировать.' + #13#10 +
           'Установка отменена.' + #13#10 + #13#10 + ManualDownloadText(),
           mbInformation, MB_OK);
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if (CurPageID = wpWelcome) and NeedWebView2 and (not WebView2Done) then
    Result := DownloadAndInstallWebView2();
end;

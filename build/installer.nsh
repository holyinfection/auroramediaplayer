; Aurora installer customisation.
;
; Compiled into electron-builder's NSIS template via the "include" key. Only
; MUI2 defines that the template does not already set are used here, because a
; wrong !define aborts the whole build with a line number and nothing else.
;
; The aim is that the first window a person sees already belongs to Aurora:
; its own header art, its own copy, its own colours, and Russian throughout.
; The base button captions come from "language": "1049" in package.json, which
; is why they are not overridden here.

; ------------------------------------------------------------- page wording
!define MUI_WELCOMEPAGE_TITLE "Aurora"
!define MUI_WELCOMEPAGE_TEXT "Музыка из Яндекс Музыки, SoundCloud и YouTube Music — в одном окне.$\r$\n$\r$\nУстановим приложение в папку на этом компьютере. Настройки, плейлисты и любимые треки останутся на месте при обновлении с прошлой версии."

!define MUI_LICENSEPAGE_TEXT_TOP "Пара слов о том, как это работает"
!define MUI_LICENSEPAGE_TEXT_BOTTOM "Обычные условия для открытого плеера, без сюрпризов."
!define MUI_LICENSEPAGE_BUTTON "Продолжить"

!define MUI_DIRECTORYPAGE_TEXT_TOP "Куда установить Aurora"

!define MUI_FINISHPAGE_TITLE "Готово"
!define MUI_FINISHPAGE_TEXT "Aurora установлена.$\r$\n$\r$\nЗапустите её сейчас или позже — ярлык уже на рабочем столе."
!define MUI_FINISHPAGE_RUN_TEXT "Запустить Aurora"

; A link to the release notes on the last page: after an update people want to
; know what changed, and the answer should not be a manual search.
!define MUI_FINISHPAGE_LINK "Что нового в этой версии"
!define MUI_FINISHPAGE_LINK_LOCATION "https://github.com/holyinfection/auroramediaplayer/releases/latest"

; The title bar is the only place NSIS will show the product name for free.
BrandingText "Aurora — музыкальный плеер"

; ------------------------------------------------------------- install hooks
!macro customInstall
  ; Record where this copy lives so the app can tell an installed build from a
  ; portable folder and update itself accordingly.
  WriteRegStr HKCU "Software\Aurora" "Installed" "1"
  WriteRegStr HKCU "Software\Aurora" "InstallDir" "$INSTDIR"
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Aurora"
!macroend
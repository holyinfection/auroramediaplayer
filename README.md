<p align="center">
<img alt="Aurora" src="https://shieldcn.dev/header/transparent.svg?title=Aurora&subtitle=%D0%A1%D0%BE%D0%B2%D1%80%D0%B5%D0%BC%D0%B5%D0%BD%D0%BD%D1%8B%D0%B9+%D0%B4%D0%B5%D1%81%D0%BA%D1%82%D0%BE%D0%BF%D0%BD%D1%8B%D0%B9+%D0%BE%D0%BF%D0%B5%D0%BD%D1%81%D0%BE%D1%83%D1%80%D1%81+%D0%BC%D0%B5%D0%B4%D0%B8%D0%B0%D0%BF%D0%BB%D0%B5%D0%B5%D1%80&mode=dark&font=fira-code">
</p>
<p align="center">
  <a href="https://github.com/holyinfection/auroramediaplayer/releases/latest"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/github/holyinfection/auroramediaplayer/release.svg?variant=secondary&amp;size=lg&amp;font=fira-code&amp;mode=dark"><img alt="badge" src="https://shieldcn.dev/github/holyinfection/auroramediaplayer/release.svg?variant=secondary&amp;size=lg&amp;font=fira-code&amp;mode=light"></picture></a>
  <a href="https://github.com/holyinfection/auroramediaplayer"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/github/holyinfection/auroramediaplayer/license.svg?variant=secondary&amp;size=lg&amp;font=fira-code&amp;mode=dark"><img alt="badge" src="https://shieldcn.dev/github/holyinfection/auroramediaplayer/license.svg?variant=secondary&amp;size=lg&amp;font=fira-code&amp;mode=light"></picture></a>
  <a href="https://github.com/holyinfection/auroramediaplayer/commits"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/github/holyinfection/auroramediaplayer/last-commit.svg?variant=secondary&amp;size=lg&amp;font=fira-code&amp;mode=dark"><img alt="badge" src="https://shieldcn.dev/github/holyinfection/auroramediaplayer/last-commit.svg?variant=secondary&amp;size=lg&amp;font=fira-code&amp;mode=light"></picture></a>
</p>
<p align="center">
  <a href="https://skillicons.dev">
    <img src="https://skillicons.dev/icons?i=js,python,html,css,cs,electron&theme=dark" />
  </a>
</p>

---

## Возможности

- **Единая медиатека:** стриминг и поиск треков из **Яндекс Музыки**, **SoundCloud** и **YouTube Music**.
- **Поток и «Моя волна»:** генерация персональных рекомендаций с гибкой настройкой параметров и быстрым переключением режимов.
- **Аудиовизуализаторы:** несколько режимов визуализации звука, реагирующих на частоты в реальном времени (включая фоновую «Ленту» и визуализацию в полноэкранном режиме).
- **Полноэкранный плеер:** адаптивный интерфейс с динамическим размытием фона, отображением текстов песен и обложкой.
- **Итоги и аналитика:** подробная статистика прослушанных треков, любимых исполнителей и истории воспроизведения.
- **Автообновление:** встроенная проверка и установка свежих версий прямо из приложения.

---

## Установка

1. Перейдите на страницу **[последнего релиза](https://github.com/holyinfection/auroramediaplayer/releases/latest)**.
2. Скачайте актуальный установщик (`.exe`) из раздела **Assets**.
3. Запустите установщик и следуйте инструкциям на экране.

> **Примечание:** При первом запуске Windows SmartScreen может показать предупреждение, так как приложение не подписано коммерческим сертификатом. Нажмите *«Подробнее» → «Выполнить в любом случае»*.

---

## Сборка из исходников

Для локальной разработки и сборки потребуются установленные **Node.js** и **pnpm**.

```bash
# Клонирование репозитория
git clone https://github.com/holyinfection/auroramediaplayer
cd auroramediaplayer

# Установка зависимостей
pnpm install

# Загрузка необходимых runtime-компонентов (Python, FFmpeg и др.)
pnpm run fetch-runtime

# Запуск в режиме разработки
pnpm start
```

### Сборка дистрибутива

```bash
pnpm run dist
```
Готовый установщик появится в папке `dist` / `installer`.

---

## Лицензия

Проект распространяется под лицензией **MIT** — подробности в файле [LICENSE](LICENSE).

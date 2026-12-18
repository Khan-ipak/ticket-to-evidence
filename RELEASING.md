# Публикация в npm

Публикация автоматическая: workflow `.github/workflows/release.yml` срабатывает на тег версии.
Он прогоняет тесты, проверяет, что собранный пакет ставится и работает, публикует его в npm с [provenance](https://docs.npmjs.com/generating-provenance-statements) и создаёт GitHub Release.

## Один раз

1. **Проверить имя.** `npm view ticket-to-evidence`: если пакет не найден (`404`), имя свободно.
   Если занято — поменяйте `name` в `package.json` (например, на `@khan-ipak/ticket-to-evidence`) и команды `npx` в README.
2. **Токен npm.** На npmjs.com → аватар → *Access Tokens* → *Generate New Token* → **Granular Access Token**:
   права *Read and write* на пакеты, срок — по вашей политике. Скопируйте токен.
3. **Секрет в GitHub.** Репозиторий → *Settings* → *Secrets and variables* → *Actions* → *New repository secret*:
   имя `NPM_TOKEN`, значение — токен. Никуда больше токен не вставляйте.

## Каждый релиз

**Через интерфейс GitHub** (без терминала): *Releases* → *Draft a new release* → в *Choose a tag* введите новый тег, например `v0.1.0`, и выберите *Create new tag on publish* (ветка `main`) → *Generate release notes* → *Publish release*.
Версия в `package.json` должна совпадать с тегом; для следующих версий её сначала поднимают отдельным PR.

**Через терминал:**

```bash
npm version patch        # или minor / major: меняет package.json и создаёт тег vX.Y.Z
git push origin main --follow-tags
```

Через пару минут пакет появится на npmjs.com, а на GitHub — Release с автоматическими заметками.
Если тег не совпадает с версией в `package.json` или секрета нет, workflow остановится с понятной ошибкой.

## После первой публикации

Добавьте значок npm в начало README:

```markdown
[![npm](https://img.shields.io/npm/v/ticket-to-evidence)](https://www.npmjs.com/package/ticket-to-evidence)
```

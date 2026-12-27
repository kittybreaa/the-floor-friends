# THE FLOOR: FRIENDS v4

## Deploy on Render
- Create a Web Service from this repository.
- Build command: `npm install`
- Start command: `npm start`
- No Unsplash key is required. Image search uses the Wikimedia Commons API first and Openverse as a fallback.

## Image search and review
- The host enters supported categories such as `Профессии`, `Овощи и фрукты`, `Инструменты`, `Животные`, `Транспорт`, `Цветы`, `Мебель`, `Посуда`, `Одежда`, `Бытовая техника`, `Школьные принадлежности`, or `Спорт`.
- The server expands each category into specific named objects/professions and searches for each one separately.
- The host sees the expected answer, photographer/creator, source, and license information, and can remove or replace a photo and reorder the deck.
- The catalogs are not perfect visual classifiers. The host must inspect every image before starting.
- For a category that is not in the built-in list, the app currently asks for a supported category instead of pretending that broad category results are reliable.

## Game rules
- Host creates a room; players join with the code.
- Two random non-host players are selected for the duel.
- Each player starts with 60 seconds of personal time.
- Only the active player's clock decreases.
- Host confirms a correct spoken answer; the image and turn move to the opponent.
- Active player can pass; 3 seconds are deducted and the turn moves to the opponent.
- First player to run out of time loses.

## Image attribution
The host panel links to the original file page and displays the available creator and license metadata. Check the original file page for the exact license terms before using an image publicly.


### Категория «Сериалы»
Добавлен отдельный список известных сериалов. Для каждого названия выполняется самостоятельный поиск фотографий/материалов в Wikimedia Commons с Openverse в качестве дополнительного источника. Ведущий обязательно проверяет, что найденное изображение действительно относится к указанному сериалу.


## Готовые паки
На главной странице ведущий может загрузить JSON-файл пака. Формат см. в `sample-pack.json`. Структура: `name` и `categories`, у каждой категории `name` и массив `words`. Элемент `words` может быть строкой (`"Банан"`) или объектом с `answer` и необязательным `searchTerm`. Максимум 1000 слов на пак. После создания комнаты кнопка поиска отправляет каждое слово на отдельный поиск фотографий в Wikimedia Commons с Openverse в качестве дополнительного источника. Ведущий обязательно проверяет результаты перед стартом.


## Поиск большого пака (v8)

Пак обрабатывается партиями по 10 слов. На экране ведущего показывается прогресс, для каждого слова создаётся отдельная карточка. Если фотография не найдена, слово остаётся в списке с пометкой «ФОТО НЕ НАЙДЕНО» и не добавляется в одобренную колоду автоматически. Сервер принимает до 20 слов за один запрос. Поиск сначала использует Wikimedia Commons; Openverse вызывается как резерв, если Commons не дал результата. Результаты всё равно нужно проверять вручную: совпадение метаданных не является компьютерным распознаванием содержимого изображения.


## Поиск изображений (v9)

Для каждого слова сначала выполняется поиск статьи в обычной русской Википедии (`ru.wikipedia.org`) и используется главное изображение статьи, если оно есть. Если изображения нет, поиск продолжается в Wikimedia Commons, затем в Openverse. Изображения и лицензии необходимо проверять перед игрой.

# MyAI Cloud — prywatny czat z pamięcią i zdjęciami

MyAI Cloud to aplikacja jednego prywatnego użytkownika. Nie używa Google Colab ani stale uruchomionego serwera GPU. Frontend i API działają jako Cloudflare Worker, model jest wywoływany przez Cloudflare Workers AI, wiadomości i pamięć są przechowywane w D1, a zdjęcia w prywatnym bucketcie R2.

## Co zawiera projekt

* Minimalistyczny interfejs czatu w języku polskim.
* Logowanie jednym hasłem i sesja w ciasteczku HttpOnly, Secure, SameSite=Strict.
* Wiele rozmów, zmiana nazwy i usuwanie rozmów.
* Trwała historia w Cloudflare D1; interfejs ładuje po 50 wiadomości i pozwala doładować starsze.
* Dodawanie do 3 zdjęć do jednej wiadomości: JPG, PNG lub WebP, maks. 5 MB na plik.
* Zdjęcia są przechowywane prywatnie w Cloudflare R2 i wyświetlane w historii po zalogowaniu.
* Analiza obrazu przez model Llama Vision. Przy kilku zdjęciach każde jest analizowane, a model tekstowy tworzy wspólną odpowiedź.
* Wklejanie zdjęć ze schowka, przeciąganie do czatu i podgląd przed wysłaniem.
* Historia jest stronicowana po 50 wiadomości, więc można wygodnie wracać do starszej części długiej rozmowy.
* Pamięć długoterminowa: co trzy wiadomości użytkownika asystent próbuje odświeżyć streszczenie rozmowy i zapisać maksymalnie pięć trwałych informacji. Można też dodawać i usuwać wspomnienia ręcznie.
* W pytaniach odnoszących się do ostatniego załącznika aplikacja może ponownie przekazać ostatnie zdjęcia do modelu.

## Modele

Domyślnie:

* Tekst: `@cf/meta/llama-3.1-8b-instruct-fast`
* Zdjęcia: `@cf/meta/llama-3.2-11b-vision-instruct`

Nazwy modeli możesz zmienić w `wrangler.jsonc` (`TEXT\_MODEL` i `VISION\_MODEL`). Model Vision wymaga jednorazowego zaakceptowania licencji Meta przed pierwszym użyciem. Instrukcja jest poniżej.

## Wymagania

* Konto Cloudflare z włączonym Workers, D1, R2 i Workers AI.
* Node.js w aktualnej wersji LTS oraz npm.
* Konto GitHub, jeśli chcesz przechowywać kod w prywatnym repozytorium.

Projekt nie wymaga karty GPU ani uruchomionego komputera po wdrożeniu. Nie mogę jednak zagwarantować, że Cloudflare nie poprosi o dodatkową weryfikację konta lub metodę rozliczeniową.

## Wdrożenie krok po kroku

### 1\. Umieść kod na GitHub

1. Pobierz ZIP i rozpakuj folder `myai-cloud`.
2. Utwórz **prywatne** repozytorium na GitHub.
3. Wgraj do niego pliki projektu (zawartość folderu `myai-cloud`).
4. Sklonuj repozytorium na komputer:

```bash
git clone https://github.com/TWOJ\_LOGIN/TWOJE\_REPO.git
cd TWOJE\_REPO
npm install
```

Nie dodawaj do repozytorium haseł, tokenów Cloudflare ani plików `.dev.vars`.

### 2\. Zaloguj Wrangler do Cloudflare

```bash
npx wrangler login
```

Otworzy się przeglądarka, w której zatwierdzisz dostęp.

### 3\. Utwórz bazę D1

```bash
npx wrangler d1 create myai-db
```

Polecenie zwróci `database\_id`. Otwórz `wrangler.jsonc` i zamień tekst:

```text
UZUPELNIJ\_PO\_UTWORZENIU\_D1
```

na otrzymany identyfikator. Nie zmieniaj nazwy `myai-db` ani bindingu `DB`.

### 4\. Utwórz prywatny bucket zdjęć w R2

```bash

```

Bucket nie jest wystawiony publicznie. Odczyt zdjęć przechodzi przez Worker, który wymaga zalogowanej sesji.

### 5\. Utwórz tabele

Po uzupełnieniu `database\_id` uruchom:

```bash
npx wrangler d1 migrations apply myai-db --remote
```

To utworzy tabele rozmów, wiadomości, załączników, pamięci i streszczeń.

### 6\. Ustaw hasło i sekret sesji

Najpierw wygeneruj długi losowy sekret sesji:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Następnie ustaw dwa sekrety. Wrangler poprosi o wpisanie wartości:

```bash
npx wrangler secret put APP\_PASSWORD
npx wrangler secret put SESSION\_SECRET
```

`APP\_PASSWORD` to hasło, którym będziesz logować się do MyAI. `SESSION\_SECRET` to wygenerowany losowy ciąg. Obie wartości trzymaj poza repozytorium.

### 7\. Zaakceptuj licencję modelu Vision (jednorazowo)

Model `@cf/meta/llama-3.2-11b-vision-instruct` wymaga akceptacji licencji Meta przed pierwszym użyciem. W panelu Cloudflare utwórz token API z uprawnieniami do Workers AI i przygotuj Account ID. Następnie w terminalu ustaw zmienne `CF\_ACCOUNT\_ID` i `CF\_API\_TOKEN`, po czym wyślij żądanie:

```bash
curl "https://api.cloudflare.com/client/v4/accounts/$CF\_ACCOUNT\_ID/ai/run/@cf/meta/llama-3.2-11b-vision-instruct" \\
  -X POST \\
  -H "Authorization: Bearer $CF\_API\_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"prompt":"agree"}'
```

Nie umieszczaj tokenu w pliku projektu ani w repozytorium. Po zaakceptowaniu licencji usuń token z terminalowej sesji/zmiennych środowiskowych.

### 8\. Wdróż MyAI

```bash
npm run deploy
```

Wrangler wyświetli adres w rodzaju `https://myai-cloud.TWOJ\_SUBDOMAIN.workers.dev`. Otwórz go i zaloguj się hasłem z kroku 6.

### 9\. Sprawdź działanie

* Wyślij zwykłą wiadomość.
* Kliknij `+` i dodaj jedno lub kilka zdjęć.
* Sprawdź, czy podgląd jest widoczny przed wysłaniem.
* Otwórz nową rozmowę, wróć do poprzedniej i sprawdź historię.
* Otwórz „Moja pamięć”, aby zobaczyć automatycznie zapisane informacje lub dodać własne.

Endpoint kontrolny: `https://TWOJ\_ADRES/api/health`.

## Limity i prywatność — przeczytaj

* Cloudflare Workers AI na planie Free ma dzienny limit 10 000 Neurons. Po wyczerpaniu limitu kolejne wywołania AI mogą być odrzucane do resetu limitu. Cloudflare podaje też stawki dla użycia ponad limitu na planie płatnym. Sprawdzaj aktualne limity i cennik: https://developers.cloudflare.com/workers-ai/platform/pricing/ oraz https://developers.cloudflare.com/workers-ai/platform/limits/.
* Analiza wielu zdjęć wykonuje osobne wywołanie modelu Vision dla każdego zdjęcia i dodatkowe wywołanie modelu tekstowego do połączenia wyników. Może zużywać darmowy limit szybciej niż zwykły czat.
* D1 i R2 mają własne limity i zasady rozliczeń. Przed przechowywaniem dużej liczby zdjęć sprawdź cennik R2: https://developers.cloudflare.com/r2/pricing/.
* Historia i pliki są przechowywane w Twoim koncie Cloudflare. Model AI otrzymuje tekst rozmowy oraz aktualnie analizowane zdjęcia jako dane wejściowe do wnioskowania.
* Aplikacja jest jednoosobowa: wspólne hasło daje dostęp do całej historii. Nie ma jeszcze wielu kont ani ról.
* Nie ma sztywnego limitu długości rozmowy po stronie interfejsu; starsze wiadomości są stronicowane, a model dostaje bieżący fragment, streszczenie i dobrane wspomnienia. To nie oznacza, że model ma wszystkie wiadomości w swoim oknie kontekstu naraz.
* Dla bezpieczeństwa używaj unikalnego hasła. Dodaj regułę rate limiting dla `/api/login` w Cloudflare, jeśli aplikacja będzie publicznie dostępna.

## Aktualizacja

Po zmianie kodu:

```bash
git add .
git commit -m "Update MyAI"
git push
npm run deploy
```

## Struktura

```text
myai-cloud/
├── migrations/0001\_init.sql
├── public/index.html
├── src/index.ts
├── package.json
├── tsconfig.json
└── wrangler.jsonc
```


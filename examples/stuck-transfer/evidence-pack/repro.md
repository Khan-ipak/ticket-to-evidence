# Repro: SUP-48213

1. Install the app version from the ticket (4.12.0) on a test device/emulator (customer: Samsung Galaxy A54).
2. In the test environment, add ≥ 33 s latency to "processing" (e.g. Toxiproxy / WireMock fixed delay).
3. Главная → Переводы → На карту
4. Ввести номер карты получателя и сумму 1 500 000 сум
5. Нажать «Перевести»
6. Дождаться ошибки и нажать «Повторить»
7. When the app shows the error, immediately tap "Retry" / submit the same operation again.
8. Expected (bug reproduced): Latency spike in external dependency (processing) → App reported failure, but the server completed the operation → The same money operation was executed twice

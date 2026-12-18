import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/redact.js';

test('Uzbek PINFL, passport and bank account', () => {
  const r = redact('ПИНФЛ: 31234567890123, паспорт AA1234567, ID card AD 7654321, счёт 20208000905123456001, р/с 2020 8000 9051 2345 6001');
  assert.doesNotMatch(r.text, /31234567890123|1234567|7654321|20208000905123456001|9051 2345/);
  assert.match(r.text, /AA\*+67/);
  assert.match(r.text, /20208\*+6001/);
  assert.ok(r.count >= 5);
});

test('standalone PINFL in JSON logs', () => {
  const r = redact('{"pinfl":"51234567890123","amount":1500000}');
  assert.doesNotMatch(r.text, /51234567890123/);
  assert.match(r.text, /"amount":1500000/);
});

test('labelled names in tickets and JSON (ru / uz / en)', () => {
  const r = redact('Клиент: Азизов Бахтиёр\nMijoz: Karimov A.\n{"sender":"Ivan Petrov","recipient": "Olga S."}\nФИО — Иванов Иван Иванович');
  for (const s of ['Азизов', 'Бахтиёр', 'Karimov', 'Ivan Petrov', 'Olga', 'Иван Иванович']) assert.ok(!r.text.includes(s), s);
  assert.match(r.text, /Клиент: А\*\*\*/);
});

test('custom terms (--mask): case-insensitive, longest first', () => {
  const r = redact('Адрес: г. Ташкент, ул. Навои 12; клиент из ТАШКЕНТА', { terms: ['ул. Навои 12', 'Ташкент'] });
  assert.doesNotMatch(r.text, /Навои|Ташкент|ТАШКЕНТ/i);
  assert.equal((r.text.match(/\[MASKED\]/g) ?? []).length, 3);
});

test('does not touch ordinary ids, amounts, timestamps', () => {
  const s = 'transferId=TR-20261128-001876 rrn=633209871 amount=1500000 ts=1764320523611 requestId=req-7f3a2c latencyMs=32815 "Customer taps Retry"';
  assert.equal(redact(s).text, s);
});

test('a label at the end of a line does not swallow the next line', () => {
  const s = 'Со слов клиента:\nПосле нажатия «Перевести» приложение зависло';
  assert.equal(redact(s).text, s);
});

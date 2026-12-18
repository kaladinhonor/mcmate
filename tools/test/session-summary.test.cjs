// Görev 13: oturum sonu özeti (tools/session-summary.cjs) — MCP log olayları, maskeleme, uyarı satırı.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mcpOzet, supOzet, md, temiz } = require('../session-summary.cjs');

test('oturum-ozeti: koordinat ve jeton maskelenir', () => {
  assert.equal(temiz('evim 120 64 -340 burada'), 'evim <koordinat> burada');
  assert.match(temiz('tok eyJhbGciOiJIUzI1NiJ9abcdefghijklmnop'), /<gizli>/);
});

test('oturum-ozeti: MCP olaylari sayilir, kalici durdurma ve kick nedeni ozetlenir', () => {
  const L = [
    { t: '2026-12-17T10:00:00Z', ev: 'login_attempt' },
    { t: '2026-12-17T10:00:03Z', ev: 'mcp', msg: '[mcp] logged in to Minecraft (version 26.3)' },
    { t: '2026-12-17T10:05:00Z', ev: 'setback_storm', msg: '[setback_storm] {}' },
    { t: '2026-12-17T10:06:00Z', ev: 'self_quit', msg: '[self_quit] kritik_firtina: ...' },
    { t: '2026-12-17T10:06:01Z', ev: 'conn_lost', category: 'anticheat', reconnect: false, reason: 'Kicked at 100 64 200' },
    { t: '2026-12-17T10:06:02Z', ev: 'conn_stop', state: 'stopped_selfquit', permanent: true, reason: 'kendim ciktim' },
    { t: '2026-12-17T10:06:03Z', ev: 'mcp-conn', msg: '[mcp-conn] end reason=socketClosed up=1ms lastPacket=x death=never hp=20' },
  ];
  const m = mcpOzet(L);
  assert.equal(m.girisDenemesi, 1);
  assert.equal(m.girisBasarili, 1);
  assert.equal(m.geriCekmeFirtinasi, 1);
  assert.equal(m.kendiCikis.length, 1);
  assert.equal(m.baglantiKaybi[0].kategori, 'anticheat');
  assert.match(m.baglantiKaybi[0].neden, /<koordinat>/);
  assert.equal(m.kaliciDurdurma[0].durum, 'stopped_selfquit');
  assert.equal(m.oturumBitisleri[0].olum, 'never');
  const s = supOzet([{ ts: '2026-12-17T10:01:00Z', t: 'acil_cikis', kim: 'Alice', source: 'discord_text' }, { ts: '2026-12-17T10:02:00Z', t: 'modelsiz_dur' }]);
  const metin = md({ aralik: { bas: 'a', bit: 'b', dakika: 30 }, profil: 'gercek', bot: 'Botley', olcum: { olum: 0, kick: 0, modelTur: 3, maliyetUsd: 0.01, saatlikUsd: 0.02, beceri: 1, beceriOk: 1, basariOrani: 100, grim: 'yok' }, mcp: m, supervizor: s, baglantiDurumu: { durum: 'stopped_selfquit', kalici: true } });
  assert.match(metin, /Acil çıkış komutu: 10:01:00 Alice \(discord_text\)/);
  assert.match(metin, /\*\*Dikkat:\*\*.*geri çekme fırtınası/);
});

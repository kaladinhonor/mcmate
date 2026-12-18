// Discord ses kanalına giriş/çıkış yönetimi (A07-5, KARARLAR.md "Discord ses kanalına giriş ve çıkış") ve
// sınırlı geri çekilmeli yeniden bağlanma (A05-9).
// - Köprü açılınca kanala girmez; "sese gel" isteğiyle (yalnız doğrulanmış arkadaş) girer: gel(kanalId).
// - Kanalda insan kalmayınca bosBeklemeMs (~30 sn) sonra çıkar. "sesten çık" ile çıkar: cik().
// - Bağlantı koparsa yalnız "kanalda olmalı" durumu doğruyken (hedefKanalId) geri çekilmeli yeniden dener.
// - Biri botu kanaldan çıkarırsa (close 4014, başka kanala taşınma değilse) yeniden girmez.
// - Yeniden girişte eski oynatıcı durdurulur, eski bağlantı dinleyicileriyle birlikte yok edilir.
// Discord nesneleri (voice modülü, client) dışarıdan verilir; testler sahte nesnelerle çalışır.

export const GERI_CEKILME_MS = [5000, 15000, 60000, 300000];

export class SesKanali {
  /**
   * @param {object} o
   * @param {object} o.voice  @discordjs/voice modülü (joinVoiceChannel, entersState, VoiceConnectionStatus, createAudioPlayer, NoSubscriberBehavior)
   * @param {() => object} o.istemci  discord.js Client döndürür
   * @param {string} o.guildId
   * @param {string} o.varsayilanKanalId  istek sahibi seste değilse girilecek kanal (ayarlar.sesKanaliId)
   * @param {(kanalId: string) => number|null} o.insanSayisi  kanaldaki bot olmayan kişi sayısı
   * @param {(baglanti: object) => void} [o.baglantiKur]  bağlanınca (alıcıyı dinlemeye başla)
   * @param {() => void} [o.baglantiBitti]  bağlantı kapanınca (dinleyicileri temizle)
   */
  constructor({
    voice, istemci, guildId, varsayilanKanalId, insanSayisi = () => null,
    baglantiKur = () => {}, baglantiBitti = () => {},
    bosBeklemeMs = 30000, geriCekilmeMs = GERI_CEKILME_MS, hazirZamanAsimiMs = 30000, kopmaToleransMs = 5000,
    log = () => {}, uyar = () => {}, zaman = { setTimeout, clearTimeout },
  }) {
    Object.assign(this, { voice, istemci, guildId, varsayilanKanalId, insanSayisi, baglantiKur, baglantiBitti, bosBeklemeMs, geriCekilmeMs, hazirZamanAsimiMs, kopmaToleransMs, log, uyar, zaman });
    this.hedefKanalId = null; // null: kanalda olmamalı
    this.kanalId = null;
    this.baglanti = null;
    this.oynatici = null;
    this.bagli = false;
    this.deneme = 0;
    this.yenidenGiris = 0;
    this.sonGiris = null;
    this._bosZ = null;
    this._yenidenZ = null;
    this._baglaniyor = null;
    // Görev 20 A31(4): her cik() nesli artırır; bağlanma sürerken çıkış istenirse await sonrası kanala girilmez.
    this._nesil = 0;
  }

  durum() {
    return { hedefKanalId: this.hedefKanalId, kanalId: this.kanalId, bagli: this.bagli, deneme: this.deneme, yenidenGiris: this.yenidenGiris, sonGiris: this.sonGiris, bosSayac: !!this._bosZ };
  }

  _zaman(fn, ms) { const z = this.zaman.setTimeout(fn, ms); z?.unref?.(); return z; }
  _bosIptal() { if (this._bosZ) { this.zaman.clearTimeout(this._bosZ); this._bosZ = null; } }
  _yenidenIptal() { if (this._yenidenZ) { this.zaman.clearTimeout(this._yenidenZ); this._yenidenZ = null; } }

  /**
   * Kanala gir (ya da kanal değiştir). kanalId yoksa varsayılan kanal.
   * @returns {Promise<{ok: boolean, durum: 'girildi'|'zaten'|'hata', kanalId: string, hata?: string}>}
   */
  async gel(kanalId, neden = 'istek') {
    const hedef = kanalId || this.varsayilanKanalId;
    if (!hedef) return { ok: false, durum: 'hata', kanalId: null, hata: 'kanal yok' };
    this.hedefKanalId = hedef;
    this.deneme = 0;
    this._yenidenIptal();
    if (this.baglanti && this.bagli && this.kanalId === hedef) { this._bosKontrol(); return { ok: true, durum: 'zaten', kanalId: hedef }; }
    this.log(`ses kanalına giriliyor (${neden})`);
    try {
      await this._baglan(hedef);
      return { ok: true, durum: 'girildi', kanalId: hedef };
    } catch (e) {
      this.uyar(`ses kanalına girilemedi: ${e.message}`);
      this._yenidenPlanla();
      return { ok: false, durum: 'hata', kanalId: hedef, hata: e.message };
    }
  }

  /** Kanaldan çık ve kanalda kalma isteğini kaldır (yeniden bağlanma da durur). Oyundan çıkmak DEĞİLDİR. */
  cik(neden = 'istek') {
    const iceride = !!this.baglanti;
    this._nesil++;
    this.hedefKanalId = null;
    this.deneme = 0;
    this._yenidenIptal();
    this._bosIptal();
    this._yik();
    if (iceride) this.log(`ses kanalından çıkıldı (${neden})`);
    return iceride;
  }

  /** VoiceStateUpdate geldiğinde çağrılır: botun taşınmasını izler, kanal boşalınca çıkış sayacını kurar/iptal eder. */
  sesDurumuDegisti(eski, yeni) {
    const botId = this.istemci()?.user?.id;
    const v = yeni ?? eski;
    // Görev 20 A41(5): bot başka bir sunucuda da seste olabilir; yalnız bu guild'in olayları
    const g = v?.guild?.id;
    if (g && this.guildId && g !== this.guildId) return;
    if (botId && v?.id === botId && yeni?.channelId && this.baglanti && yeni.channelId !== this.kanalId) {
      this.log('bot başka ses kanalına taşındı');
      this.kanalId = yeni.channelId;
      if (this.hedefKanalId) this.hedefKanalId = yeni.channelId;
    }
    this._bosKontrol();
  }

  _bosKontrol() {
    if (!this.baglanti || !this.kanalId) { this._bosIptal(); return; }
    const n = this.insanSayisi(this.kanalId);
    if (n === 0) {
      if (!this._bosZ) {
        this.log(`ses kanalında insan kalmadı; ${Math.round(this.bosBeklemeMs / 1000)} sn sonra çıkılacak`);
        this._bosZ = this._zaman(() => {
          this._bosZ = null;
          if (this.insanSayisi(this.kanalId) === 0) this.cik('kanalda insan kalmadı');
        }, this.bosBeklemeMs);
      }
    } else if (n > 0) {
      this._bosIptal();
    }
  }

  _yik() {
    const b = this.baglanti;
    const o = this.oynatici;
    this.baglanti = null;
    this.oynatici = null;
    this.bagli = false;
    this.kanalId = null;
    try { o?.stop(true); } catch { /* */ }
    if (b) {
      try { b.destroy(); } catch { /* */ }
      try { this.baglantiBitti(); } catch (e) { this.uyar(`bağlantı temizliği: ${e.message}`); }
    }
  }

  async _baglan(kanalId) {
    const { joinVoiceChannel, entersState, VoiceConnectionStatus, createAudioPlayer, NoSubscriberBehavior } = this.voice;
    this._bosIptal();
    this._yik(); // eski oynatıcı durdurulur, eski bağlantı dinleyicileriyle yok edilir (A05-9)
    const nesil = this._nesil;
    const guild = await this.istemci().guilds.fetch(this.guildId);
    if (nesil !== this._nesil || !this.hedefKanalId) throw new Error('bağlanırken sesten çıkış istendi');
    const b = joinVoiceChannel({
      channelId: kanalId,
      guildId: this.guildId,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false, // ses almak için şart
      selfMute: false,
    });
    this.baglanti = b;
    this.kanalId = kanalId;
    b.on('stateChange', (_o, y) => this._durumDegisti(b, y));
    b.on('error', (e) => this.uyar(`ses bağlantısı: ${e?.message ?? e}`));
    try {
      await entersState(b, VoiceConnectionStatus.Ready, this.hazirZamanAsimiMs);
    } catch (e) {
      if (this.baglanti === b) this._yik();
      throw new Error(`bağlantı hazır olmadı (${e?.message ?? e})`);
    }
    if (this.baglanti !== b) throw new Error('bağlantı başka bir istekle değişti');
    this.bagli = true;
    this.deneme = 0;
    this.sonGiris = new Date().toISOString();
    const o = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    o.on('error', (e) => this.uyar(`oynatıcı: ${e?.message ?? e}`));
    b.subscribe(o);
    this.oynatici = o;
    this.baglantiKur(b);
    this.log('ses kanalına girildi (DAVE alıcı tarafı @discordjs/voice + davey)');
    this._bosKontrol();
  }

  async _durumDegisti(b, y) {
    if (b !== this.baglanti) return;
    const { entersState, VoiceConnectionStatus, VoiceConnectionDisconnectReason } = this.voice;
    this.bagli = y.status === VoiceConnectionStatus.Ready;
    if (y.status === VoiceConnectionStatus.Destroyed) {
      // Görev 20 A31(5): bağlantı bizim _yik'imiz olmadan yok edildi: oynatıcıyı durdur (bekleyen çalma çözülsün),
      // dinleyicileri temizle; kanalda olmalıysa yeniden gir.
      this.uyar('ses bağlantısı yok edildi');
      this._yik();
      this._yenidenPlanla();
      return;
    }
    if (y.status !== VoiceConnectionStatus.Disconnected) return;
    // Taşınma ya da kısa kopma: Discord birkaç saniye içinde yeniden sinyalleşir
    try {
      await Promise.race([
        entersState(b, VoiceConnectionStatus.Signalling, this.kopmaToleransMs),
        entersState(b, VoiceConnectionStatus.Connecting, this.kopmaToleransMs),
      ]);
      return;
    } catch { /* gerçekten koptu */ }
    if (b !== this.baglanti) return;
    const atildi = y.reason === VoiceConnectionDisconnectReason?.WebSocketClose && y.closeCode === 4014;
    if (atildi) {
      // Biri botu kanaldan çıkardı: kullanıcının kararı; yeniden girme
      this.cik('kanaldan çıkarıldı');
      return;
    }
    this.uyar('ses bağlantısı koptu');
    this._yik();
    this._yenidenPlanla();
  }

  _yenidenPlanla() {
    if (!this.hedefKanalId) return; // kanalda olmamalı: deneme yok
    this._yenidenIptal();
    const ms = this.geriCekilmeMs[Math.min(this.deneme, this.geriCekilmeMs.length - 1)];
    this.deneme++;
    this.log(`ses kanalına ${Math.round(ms / 1000)} sn sonra yeniden girilecek (deneme ${this.deneme})`);
    this._yenidenZ = this._zaman(async () => {
      this._yenidenZ = null;
      const hedef = this.hedefKanalId;
      if (!hedef) return;
      this.yenidenGiris++;
      try {
        await this._baglan(hedef);
      } catch (e) {
        this.uyar(`yeniden giriş: ${e.message}`);
        this._yenidenPlanla();
      }
    }, ms);
  }
}

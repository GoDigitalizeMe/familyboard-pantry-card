/**
 * Familyboard Pantry Card
 *
 * A barcode-driven pantry/storage manager on top of the "Familyboard
 * Pantry" custom integration (which itself is a thin layer over Grocy).
 * Designed for a wall-mounted tablet with a Bluetooth handheld scanner
 * that acts as a keyboard (types the scanned code + Enter into whatever
 * input is focused) - no native Bluetooth code needed here, just a
 * focused text input.
 *
 * Unlike the other Familyboard cards, this one builds its chrome (header,
 * tabs, the scan/admin text inputs) exactly once and never replaces it via
 * innerHTML afterwards - a full re-render while a barcode scanner is mid-
 * "typing" into the input, or a modal is open, would blow away keystrokes
 * or interrupt the flow. Only the data-driven sub-panels (browse list,
 * admin's registered-locations list, status banners) get their innerHTML
 * replaced on data updates.
 */

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

/**
 * Tints a color toward the current card background instead of compositing
 * a flat alpha over whatever sits behind the element, so it stays legible
 * in both light and dark HA themes. See familyboard-tasks-card for the
 * original rationale.
 */
function tintedBackground(hex, percent) {
  return `color-mix(in srgb, ${hex || "#8FC1D4"} ${percent}%, var(--card-background-color, #fff) ${100 - percent}%)`;
}

function formatBestBefore(dateStr, lang) {
  if (!dateStr) return "";
  const date = new Date(dateStr);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(lang, { day: "2-digit", month: "2-digit", year: "numeric" });
}

function expiryBadgeClass(entry) {
  if (entry.overdue) return "overdue";
  if (entry.expiring_soon) return "soon";
  return "";
}

// Which field carries the product name on a stock entry isn't verified
// against a live Grocy instance (varies between /api/stock and
// /api/stock/entries) - try the likely shapes, and fall back to the
// product id so a mismatch is at least visible rather than a blank row.
function stockProductName(entry) {
  return (
    entry.product_name ||
    (entry.product && entry.product.name) ||
    entry.name ||
    `Produkt #${entry.product_id ?? "?"}`
  );
}

// Grocy's /api/stock/products/by-barcode/{barcode} response shape isn't
// verified against a live instance - try both a flat product object and a
// {product: {...}} nested composite (Grocy has historically used the
// nested shape for this specific endpoint).
function extractProduct(raw) {
  if (!raw) return null;
  const product = raw.product || raw;
  if (!product || product.id == null) return null;
  return { id: Number(product.id), name: product.name || "" };
}

class FamilyboardPantryCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._config = null;
    this._built = false;
    this._data = null;
    this._lastSignature = null;
    this._fetching = false;
    this._refreshTimer = null;
    this._mode = "scan";
    this._activeLocation = null;
    this._filter = { locations: new Set() };
    this._pendingProduct = null;
  }

  setConfig(config) {
    if (!config || !config.entity) {
      throw new Error("familyboard-pantry-card: 'entity' is required (the Familyboard Pantry sensor entity).");
    }
    this._config = { title: null, language: "de", ...config };
    if (!this._built) this._buildChrome();
    this._headerTitleEl.textContent = this._config.title || "Vorrat";
    this._activeLocation = this._loadActiveLocation();
    this._updateScanStatus();
  }

  set hass(hass) {
    const prevEntityState = this._hass ? this._hass.states[this._config?.entity] : null;
    this._hass = hass;
    if (!this._config) return;
    if (!this._built) this._buildChrome();

    const entityState = hass.states[this._config.entity];
    if (!entityState) {
      this._setWarning(`Entity "${escapeHtml(this._config.entity)}" not found.`);
      return;
    }
    this._clearWarning();

    const signature = `${entityState.state}|${JSON.stringify(entityState.attributes.locations || [])}`;
    if (signature !== this._lastSignature || !prevEntityState) {
      this._lastSignature = signature;
      this._fetchStock(entityState);
    }
  }

  connectedCallback() {
    this._refreshTimer = window.setInterval(() => {
      const entityState = this._hass && this._hass.states[this._config?.entity];
      if (entityState) this._fetchStock(entityState);
    }, 2 * 60 * 1000);
  }

  disconnectedCallback() {
    if (this._refreshTimer) window.clearInterval(this._refreshTimer);
  }

  getCardSize() {
    return 8;
  }

  static getStubConfig(hass) {
    const match = Object.keys(hass.states).find(
      (id) =>
        id.startsWith("sensor.") &&
        "locations" in hass.states[id].attributes &&
        "expiring_soon_days" in hass.states[id].attributes
    );
    return { entity: match || "sensor.vorratskammer_vorrat" };
  }

  static getConfigElement() {
    return document.createElement("familyboard-pantry-card-editor");
  }

  // -- localStorage: active-location context is physically tied to this
  //    tablet's scanner, not shared truth across panels/clients. --------

  _storageKey() {
    return `familyboard-pantry-active-location:${this._config?.entity || ""}`;
  }

  _loadActiveLocation() {
    try {
      const raw = window.localStorage.getItem(this._storageKey());
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  _saveActiveLocation(location) {
    this._activeLocation = location;
    try {
      if (location) window.localStorage.setItem(this._storageKey(), JSON.stringify(location));
      else window.localStorage.removeItem(this._storageKey());
    } catch {
      // localStorage unavailable (private browsing etc.) - active location
      // just won't survive a page reload, not fatal.
    }
    this._updateScanStatus();
  }

  // -- Networking -----------------------------------------------------------

  async _fetchStock(entityState) {
    if (!this._hass || this._fetching) return;
    const configEntryId = entityState.attributes.config_entry_id;
    if (!configEntryId) return;
    this._fetching = true;
    try {
      this._data = await this._hass.connection.sendMessagePromise({
        type: "familyboard_pantry/get_stock",
        config_entry_id: configEntryId,
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("familyboard-pantry-card: failed to fetch stock", err);
    } finally {
      this._fetching = false;
      this._onDataUpdated();
    }
  }

  _configEntryId() {
    const entityState = this._hass && this._hass.states[this._config?.entity];
    return entityState ? entityState.attributes.config_entry_id : null;
  }

  async _sendCommand(type, extra) {
    return this._hass.connection.sendMessagePromise({
      type: `familyboard_pantry/${type}`,
      config_entry_id: this._configEntryId(),
      ...extra,
    });
  }

  _onDataUpdated() {
    if (!this._data) return;
    if (this._mode === "browse") this._renderBrowseList();
    if (this._mode === "admin") this._renderAdminList();
  }

  // -- One-time DOM construction ------------------------------------------

  _buildChrome() {
    this._built = true;
    this.shadowRoot.innerHTML = `${this._styleTag()}
      <div class="fb-card">
        <div class="header">
          <div class="header-title"></div>
          <div class="tabs">
            <button type="button" class="tab-btn active" data-mode="scan">📷 Scannen</button>
            <button type="button" class="tab-btn" data-mode="browse">📦 Bestand</button>
            <button type="button" class="tab-btn" data-mode="admin">🏷️ Verwalten</button>
          </div>
        </div>
        <div class="warning" hidden></div>

        <div class="mode-panel mode-scan">
          <div class="scan-status"></div>
          <input class="scan-input" type="text" placeholder="Barcode scannen..." autocomplete="off" />
          <div class="scan-feedback"></div>
        </div>

        <div class="mode-panel mode-browse" hidden>
          <div class="browse-filters"></div>
          <div class="browse-list"></div>
        </div>

        <div class="mode-panel mode-admin" hidden>
          <p class="admin-hint">Unbekannten Standort-Barcode scannen, um ihn einem Grocy-Lagerort zuzuordnen.</p>
          <input class="admin-input" type="text" placeholder="Standort-Barcode scannen..." autocomplete="off" />
          <div class="admin-feedback"></div>
          <div class="admin-list"></div>
        </div>

        <div class="modal-backdrop" hidden data-modal="book">
          <div class="modal">
            <div class="modal-bar"></div>
            <div class="modal-product-name"></div>
            <div class="modal-row">
              <label>Menge</label>
              <input class="book-amount" type="number" min="0.01" step="0.01" value="1" />
            </div>
            <div class="modal-row">
              <label>Mindesthaltbarkeitsdatum (optional)</label>
              <input class="book-best-before" type="date" />
            </div>
            <div class="modal-actions">
              <button class="modal-cancel">Abbrechen</button>
              <button class="modal-save book-save">Einbuchen</button>
            </div>
          </div>
        </div>

        <div class="modal-backdrop" hidden data-modal="quick-add">
          <div class="modal">
            <div class="modal-bar"></div>
            <div class="modal-row">
              <label>Barcode</label>
              <input class="quickadd-barcode" type="text" readonly />
            </div>
            <div class="modal-row">
              <label>Name</label>
              <input class="quickadd-name" type="text" placeholder="Produktname" />
            </div>
            <button type="button" class="off-lookup-btn">Von OpenFoodFacts übernehmen</button>
            <div class="modal-actions">
              <button class="modal-cancel">Abbrechen</button>
              <button class="modal-save quickadd-save">Anlegen &amp; weiter</button>
            </div>
          </div>
        </div>

        <div class="modal-backdrop" hidden data-modal="register-location">
          <div class="modal">
            <div class="modal-bar"></div>
            <div class="modal-row">
              <label>Barcode</label>
              <input class="reg-barcode" type="text" readonly />
            </div>
            <div class="modal-row">
              <label>Bezeichnung</label>
              <input class="reg-label" type="text" placeholder="z. B. Regal A1" />
            </div>
            <div class="modal-row">
              <label>Grocy-Lagerort</label>
              <select class="reg-location"></select>
            </div>
            <div class="modal-actions">
              <button class="modal-cancel">Abbrechen</button>
              <button class="modal-save reg-save">Speichern</button>
            </div>
          </div>
        </div>
      </div>`;

    this._headerTitleEl = this.shadowRoot.querySelector(".header-title");
    this._warningEl = this.shadowRoot.querySelector(".warning");
    this._scanStatusEl = this.shadowRoot.querySelector(".scan-status");
    this._scanInputEl = this.shadowRoot.querySelector(".scan-input");
    this._scanFeedbackEl = this.shadowRoot.querySelector(".scan-feedback");
    this._adminInputEl = this.shadowRoot.querySelector(".admin-input");
    this._adminFeedbackEl = this.shadowRoot.querySelector(".admin-feedback");
    this._adminListEl = this.shadowRoot.querySelector(".admin-list");
    this._browseFiltersEl = this.shadowRoot.querySelector(".browse-filters");
    this._browseListEl = this.shadowRoot.querySelector(".browse-list");

    this.shadowRoot.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => this._switchMode(btn.dataset.mode));
    });

    this._scanInputEl.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      const barcode = this._scanInputEl.value.trim();
      this._scanInputEl.value = "";
      if (barcode) this._handleScan(barcode);
    });

    this._adminInputEl.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      const barcode = this._adminInputEl.value.trim();
      this._adminInputEl.value = "";
      if (barcode) this._handleAdminScan(barcode);
    });

    this.shadowRoot.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
      backdrop.addEventListener("click", (ev) => {
        if (ev.target === backdrop) this._closeModal(backdrop);
      });
      const cancelBtn = backdrop.querySelector(".modal-cancel");
      if (cancelBtn) cancelBtn.addEventListener("click", () => this._closeModal(backdrop));
    });

    this._wireBookModal();
    this._wireQuickAddModal();
    this._wireRegisterModal();

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") this._focusActiveInput();
    });
  }

  _switchMode(mode) {
    this._mode = mode;
    this.shadowRoot.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === mode);
    });
    this.shadowRoot.querySelectorAll(".mode-panel").forEach((panel) => {
      panel.toggleAttribute("hidden", !panel.classList.contains(`mode-${mode}`));
    });
    if (mode === "browse") this._renderBrowseList();
    if (mode === "admin") this._renderAdminList();
    this._focusActiveInput();
  }

  _focusActiveInput() {
    if (this._mode === "scan") this._scanInputEl.focus();
    else if (this._mode === "admin") this._adminInputEl.focus();
  }

  _setWarning(text) {
    this._warningEl.textContent = text;
    this._warningEl.removeAttribute("hidden");
  }

  _clearWarning() {
    this._warningEl.setAttribute("hidden", "");
  }

  // -- Scan mode --------------------------------------------------------

  _updateScanStatus() {
    if (!this._scanStatusEl) return;
    this._scanStatusEl.innerHTML = this._activeLocation
      ? `<span class="location-badge">📍 ${escapeHtml(this._activeLocation.label)}</span>
         <button type="button" class="location-clear-btn">Ändern</button>`
      : `<span class="location-hint">Bitte zuerst einen Lagerort-Barcode scannen.</span>`;
    const clearBtn = this._scanStatusEl.querySelector(".location-clear-btn");
    if (clearBtn) clearBtn.addEventListener("click", () => this._saveActiveLocation(null));
  }

  async _handleScan(barcode) {
    this._scanFeedbackEl.textContent = "";
    let result;
    try {
      result = await this._sendCommand("lookup_barcode", { barcode });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("familyboard-pantry-card: lookup_barcode failed", err);
      this._scanFeedbackEl.textContent = "Fehler bei der Suche.";
      return;
    }

    if (result.type === "location") {
      this._saveActiveLocation({
        barcode: result.barcode,
        location_id: result.location_id,
        label: result.label,
      });
      return;
    }
    if (result.type === "unknown_location") {
      this._scanFeedbackEl.textContent =
        "Unbekannter Standort-Barcode. Bitte im Modus \"Verwalten\" registrieren.";
      return;
    }
    if (result.type === "product") {
      const product = extractProduct(result.product);
      if (!product) {
        this._scanFeedbackEl.textContent = "Produkt konnte nicht gelesen werden.";
        return;
      }
      if (!this._activeLocation) {
        this._scanFeedbackEl.textContent = "Bitte zuerst einen Lagerort scannen.";
        return;
      }
      this._openBookModal(product);
      return;
    }
    // "unknown"
    this._openQuickAddModal(barcode);
  }

  // -- Booking modal ------------------------------------------------------

  _wireBookModal() {
    const backdrop = this.shadowRoot.querySelector('.modal-backdrop[data-modal="book"]');
    backdrop.querySelector(".book-save").addEventListener("click", async () => {
      if (!this._pendingProduct || !this._activeLocation) return;
      const amount = Number(backdrop.querySelector(".book-amount").value);
      const bestBefore = backdrop.querySelector(".book-best-before").value || null;
      if (!(amount > 0)) return;
      const saveBtn = backdrop.querySelector(".book-save");
      saveBtn.disabled = true;
      try {
        await this._sendCommand("book_stock", {
          product_id: this._pendingProduct.id,
          amount,
          location_id: this._activeLocation.location_id,
          best_before_date: bestBefore,
        });
        this._closeModal(backdrop);
        this._scanFeedbackEl.textContent = `✓ ${this._pendingProduct.name} eingebucht.`;
        const entityState = this._hass.states[this._config.entity];
        if (entityState) await this._fetchStock(entityState);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("familyboard-pantry-card: book_stock failed", err);
        this._scanFeedbackEl.textContent = "Einbuchen fehlgeschlagen.";
      } finally {
        saveBtn.disabled = false;
      }
    });
  }

  _openBookModal(product) {
    this._pendingProduct = product;
    const backdrop = this.shadowRoot.querySelector('.modal-backdrop[data-modal="book"]');
    backdrop.querySelector(".modal-product-name").textContent = product.name;
    backdrop.querySelector(".book-amount").value = "1";
    backdrop.querySelector(".book-best-before").value = "";
    this._openModal(backdrop);
  }

  // -- Quick-add modal ------------------------------------------------------

  _wireQuickAddModal() {
    const backdrop = this.shadowRoot.querySelector('.modal-backdrop[data-modal="quick-add"]');
    backdrop.querySelector(".off-lookup-btn").addEventListener("click", async () => {
      const barcode = backdrop.querySelector(".quickadd-barcode").value;
      const btn = backdrop.querySelector(".off-lookup-btn");
      btn.disabled = true;
      try {
        const result = await this._sendCommand("lookup_openfoodfacts", { barcode });
        if (result && result.name) {
          backdrop.querySelector(".quickadd-name").value = result.name;
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("familyboard-pantry-card: openfoodfacts lookup failed", err);
      } finally {
        btn.disabled = false;
      }
    });

    backdrop.querySelector(".quickadd-save").addEventListener("click", async () => {
      const barcode = backdrop.querySelector(".quickadd-barcode").value;
      const name = backdrop.querySelector(".quickadd-name").value.trim();
      if (!name) return;
      const saveBtn = backdrop.querySelector(".quickadd-save");
      saveBtn.disabled = true;
      try {
        const result = await this._sendCommand("create_product", { name, barcode });
        this._closeModal(backdrop);
        if (!this._activeLocation) {
          this._scanFeedbackEl.textContent = `✓ ${name} angelegt. Bitte Lagerort scannen, um Bestand zu buchen.`;
          return;
        }
        this._openBookModal({ id: result.product_id, name });
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("familyboard-pantry-card: create_product failed", err);
        this._scanFeedbackEl.textContent = "Anlegen fehlgeschlagen.";
      } finally {
        saveBtn.disabled = false;
      }
    });
  }

  _openQuickAddModal(barcode) {
    const backdrop = this.shadowRoot.querySelector('.modal-backdrop[data-modal="quick-add"]');
    backdrop.querySelector(".quickadd-barcode").value = barcode;
    backdrop.querySelector(".quickadd-name").value = "";
    this._openModal(backdrop);
  }

  // -- Admin mode -----------------------------------------------------------

  async _handleAdminScan(barcode) {
    this._adminFeedbackEl.textContent = "";
    let result;
    try {
      result = await this._sendCommand("lookup_barcode", { barcode });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("familyboard-pantry-card: lookup_barcode failed", err);
      this._adminFeedbackEl.textContent = "Fehler bei der Suche.";
      return;
    }

    if (result.type === "location") {
      this._adminFeedbackEl.textContent = `Bereits registriert als "${result.label}".`;
      return;
    }
    if (result.type === "unknown_location") {
      this._openRegisterModal(barcode);
      return;
    }
    this._adminFeedbackEl.textContent =
      "Das sieht nicht nach einem Standort-Barcode aus (falsches Präfix).";
  }

  _wireRegisterModal() {
    const backdrop = this.shadowRoot.querySelector('.modal-backdrop[data-modal="register-location"]');
    backdrop.querySelector(".reg-save").addEventListener("click", async () => {
      const barcode = backdrop.querySelector(".reg-barcode").value;
      const label = backdrop.querySelector(".reg-label").value.trim();
      const locationId = Number(backdrop.querySelector(".reg-location").value);
      if (!label || !locationId) return;
      const saveBtn = backdrop.querySelector(".reg-save");
      saveBtn.disabled = true;
      try {
        await this._sendCommand("register_location_barcode", {
          barcode,
          location_id: locationId,
          label,
        });
        this._closeModal(backdrop);
        this._adminFeedbackEl.textContent = `✓ "${label}" registriert.`;
        const entityState = this._hass.states[this._config.entity];
        if (entityState) await this._fetchStock(entityState);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("familyboard-pantry-card: register_location_barcode failed", err);
        this._adminFeedbackEl.textContent = "Registrieren fehlgeschlagen.";
      } finally {
        saveBtn.disabled = false;
      }
    });
  }

  _openRegisterModal(barcode) {
    const backdrop = this.shadowRoot.querySelector('.modal-backdrop[data-modal="register-location"]');
    backdrop.querySelector(".reg-barcode").value = barcode;
    backdrop.querySelector(".reg-label").value = "";
    const locations = (this._data && this._data.locations) || [];
    backdrop.querySelector(".reg-location").innerHTML = locations
      .map((loc) => `<option value="${loc.id}">${escapeHtml(loc.name)}</option>`)
      .join("");
    this._openModal(backdrop);
  }

  _renderAdminList() {
    if (!this._adminListEl || !this._data) return;
    const entries = Object.entries(this._data.location_barcodes || {});
    if (!entries.length) {
      this._adminListEl.innerHTML = `<div class="empty">Noch keine Lagerorte registriert.</div>`;
      return;
    }
    this._adminListEl.innerHTML = entries
      .map(
        ([barcode, info]) => `
        <div class="admin-row" data-barcode="${escapeHtml(barcode)}">
          <span class="admin-row-label">${escapeHtml(info.label)}</span>
          <span class="admin-row-barcode">${escapeHtml(barcode)}</span>
          <button type="button" class="admin-row-delete" title="Löschen">✕</button>
        </div>`
      )
      .join("");
    this._adminListEl.querySelectorAll(".admin-row-delete").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        const barcode = ev.target.closest(".admin-row").dataset.barcode;
        try {
          await this._sendCommand("forget_location_barcode", { barcode });
          const entityState = this._hass.states[this._config.entity];
          if (entityState) await this._fetchStock(entityState);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error("familyboard-pantry-card: forget_location_barcode failed", err);
        }
      });
    });
  }

  // -- Browse mode ------------------------------------------------------

  _renderBrowseList() {
    if (!this._browseListEl || !this._data) return;
    const lang = this._config.language === "en" ? "en" : "de";
    const locations = this._data.locations || [];
    const stock = this._data.stock || [];
    const activeFilter = this._filter.locations;

    this._browseFiltersEl.innerHTML = locations
      .map((loc) => {
        const active = activeFilter.has(loc.id);
        return `<button type="button" class="chip-btn ${active ? "active" : ""}" data-location-id="${loc.id}">${escapeHtml(loc.name)}</button>`;
      })
      .join("");
    this._browseFiltersEl.querySelectorAll(".chip-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.dataset.locationId);
        if (activeFilter.has(id)) activeFilter.delete(id);
        else activeFilter.add(id);
        this._renderBrowseList();
      });
    });

    const visible = activeFilter.size
      ? stock.filter((e) => activeFilter.has(e.location_id))
      : stock;

    if (!visible.length) {
      this._browseListEl.innerHTML = `<div class="empty">Keine Einträge.</div>`;
      return;
    }

    this._browseListEl.innerHTML = visible
      .map((entry) => {
        const badgeClass = expiryBadgeClass(entry);
        const badgeColor = badgeClass === "overdue" ? "#F2A6A0" : badgeClass === "soon" ? "#F2A65A" : "#8FC1D4";
        const locationLabels = (entry.location_barcodes || []).map((l) => l.label).join(", ");
        return `
        <div class="stock-row" style="background:${tintedBackground(badgeColor, badgeClass ? 25 : 10)};">
          <div class="stock-name">${escapeHtml(stockProductName(entry))}</div>
          <div class="stock-meta">
            <span class="stock-amount">${escapeHtml(String(entry.amount ?? ""))}</span>
            ${entry.best_before_date ? `<span class="stock-bbd ${badgeClass}">MHD ${formatBestBefore(entry.best_before_date, lang)}</span>` : ""}
            ${locationLabels ? `<span class="stock-location">${escapeHtml(locationLabels)}</span>` : ""}
          </div>
        </div>`;
      })
      .join("");
  }

  // -- Modal helpers --------------------------------------------------------

  _openModal(backdrop) {
    this._scanInputEl.disabled = true;
    this._adminInputEl.disabled = true;
    backdrop.removeAttribute("hidden");
    const firstInput = backdrop.querySelector("input:not([readonly])");
    if (firstInput) firstInput.focus();
  }

  _closeModal(backdrop) {
    backdrop.setAttribute("hidden", "");
    this._scanInputEl.disabled = false;
    this._adminInputEl.disabled = false;
    this._focusActiveInput();
  }

  _styleTag() {
    return `<style>
      :host { display: block; }
      .fb-card {
        font-family: var(--paper-font-body1_-_font-family, "Nunito", "Segoe UI", sans-serif);
        background: var(--ha-card-background, var(--card-background-color, #fff));
        border-radius: var(--ha-card-border-radius, 16px);
        box-shadow: var(--ha-card-box-shadow, 0 2px 6px rgba(0,0,0,0.15));
        overflow: hidden;
        color: var(--primary-text-color);
      }
      .header {
        padding: 14px 16px;
        background: var(--familyboard-header-background, linear-gradient(135deg, #F2A6A0, #F6D186));
        color: #2b2320;
      }
      .header-title { font-size: 1.2em; font-weight: 700; letter-spacing: 0.02em; margin-bottom: 8px; }
      .tabs { display: flex; gap: 6px; background: rgba(255,255,255,0.45); border-radius: 12px; padding: 4px; }
      .tab-btn {
        flex: 1; border: none; background: none; color: #2b2320; font: inherit; font-weight: 600;
        font-size: 0.85em; padding: 8px 6px; border-radius: 8px; cursor: pointer;
      }
      .tab-btn.active { background: rgba(255,255,255,0.9); box-shadow: 0 1px 3px rgba(0,0,0,0.2); }
      .warning { padding: 10px 16px; color: var(--error-color, #db4437); }
      .warning[hidden] { display: none; }
      .mode-panel { padding: 16px; }
      .mode-panel[hidden] { display: none; }

      .scan-status { margin-bottom: 12px; display: flex; align-items: center; gap: 10px; }
      .location-badge {
        font-weight: 700; padding: 6px 12px; border-radius: 20px;
        background: color-mix(in srgb, #8FC1D4 25%, var(--card-background-color, #fff) 75%);
      }
      .location-hint { color: var(--secondary-text-color); }
      .location-clear-btn, .off-lookup-btn {
        background: none; border: 1px solid var(--divider-color, #ddd); border-radius: 8px;
        padding: 4px 10px; font: inherit; font-size: 0.85em; cursor: pointer; color: inherit;
      }
      .scan-input, .admin-input {
        width: 100%; box-sizing: border-box; font: inherit; font-size: 1.4em; text-align: center;
        padding: 16px; border-radius: 12px; border: 2px solid var(--divider-color, #ddd);
        background: transparent; color: inherit;
      }
      .scan-input:focus, .admin-input:focus { outline: none; border-color: var(--primary-color, #F2A6A0); }
      .scan-feedback, .admin-feedback { margin-top: 10px; min-height: 1.2em; color: var(--secondary-text-color); }
      .admin-hint { margin: 0 0 10px; color: var(--secondary-text-color); font-size: 0.9em; }

      .browse-filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
      .chip-btn {
        font: inherit; font-size: 0.82em; color: var(--secondary-text-color); background: none;
        border: 1px solid var(--divider-color, #ddd); border-radius: 14px; padding: 4px 10px; cursor: pointer;
      }
      .chip-btn.active { color: var(--primary-text-color); font-weight: 700; border-color: var(--primary-color, #F2A6A0); }
      .stock-row { border-radius: 8px; padding: 10px 12px; margin-bottom: 8px; }
      .stock-name { font-weight: 700; }
      .stock-meta { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 4px; font-size: 0.82em; color: var(--secondary-text-color); }
      .stock-bbd.overdue { color: #b3261e; font-weight: 700; }
      .stock-bbd.soon { color: #a15c00; font-weight: 700; }
      .empty { text-align: center; color: var(--secondary-text-color); padding: 20px; }

      .admin-row {
        display: flex; align-items: center; gap: 10px; padding: 8px 4px;
        border-bottom: 1px solid var(--divider-color, #eee);
      }
      .admin-row-label { font-weight: 600; flex: 1; }
      .admin-row-barcode { font-size: 0.8em; color: var(--secondary-text-color); }
      .admin-row-delete { border: none; background: none; cursor: pointer; opacity: 0.6; color: inherit; }
      .admin-row-delete:hover { opacity: 1; }

      .modal-backdrop {
        position: fixed; inset: 0; background: rgba(0,0,0,0.45);
        display: flex; align-items: center; justify-content: center; z-index: 1000;
      }
      .modal-backdrop[hidden] { display: none; }
      .modal {
        background: var(--card-background-color, #fff); color: var(--primary-text-color);
        border-radius: 12px; width: min(360px, 90vw); overflow: hidden;
        box-shadow: 0 8px 24px rgba(0,0,0,0.3); display: flex; flex-direction: column;
      }
      .modal-bar { height: 8px; background: linear-gradient(135deg, #F2A6A0, #F6D186); }
      .modal-product-name { margin: 16px 16px 0; font-size: 1.1em; font-weight: 700; }
      .modal-row { margin: 14px 16px 0; display: flex; flex-direction: column; gap: 4px; }
      .modal-row label { font-size: 0.75em; color: var(--secondary-text-color); text-transform: uppercase; letter-spacing: 0.03em; }
      .modal-row input, .modal-row select {
        font: inherit; padding: 8px; border: 1px solid var(--divider-color, #ddd); border-radius: 8px;
        background: transparent; color: inherit;
      }
      .off-lookup-btn { margin: 12px 16px 0; align-self: flex-start; }
      .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin: 18px 16px 16px; }
      .modal-actions button {
        font: inherit; font-weight: 600; padding: 8px 16px; border-radius: 8px; border: none; cursor: pointer;
      }
      .modal-cancel { background: var(--secondary-background-color, rgba(0,0,0,0.06)); color: inherit; }
      .modal-save { background: var(--primary-color, #F2A6A0); color: #fff; }
    </style>`;
  }
}

customElements.define("familyboard-pantry-card", FamilyboardPantryCard);

const EDITOR_LABELS = {
  entity: "Entity",
  title: "Titel",
  language: "Sprache",
};

class FamilyboardPantryCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = config;
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  connectedCallback() {
    this._render();
  }

  _schema() {
    return [
      {
        name: "entity",
        required: true,
        selector: { entity: { filter: { integration: "familyboard_pantry" } } },
      },
      { name: "title", selector: { text: {} } },
      {
        name: "language",
        selector: {
          select: {
            mode: "dropdown",
            options: [
              { value: "de", label: "Deutsch" },
              { value: "en", label: "English" },
            ],
          },
        },
      },
    ];
  }

  _render() {
    if (!this._hass || !this._config) return;

    if (!this._form) {
      this._form = document.createElement("ha-form");
      this._form.addEventListener("value-changed", (ev) => {
        ev.stopPropagation();
        this._config = ev.detail.value;
        this.dispatchEvent(new CustomEvent("config-changed", { detail: { config: this._config } }));
      });
      this.appendChild(this._form);
    }

    this._form.hass = this._hass;
    this._form.data = { language: "de", ...this._config };
    this._form.schema = this._schema();
    this._form.computeLabel = (item) => EDITOR_LABELS[item.name] || item.name;
  }
}

customElements.define("familyboard-pantry-card-editor", FamilyboardPantryCardEditor);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "familyboard-pantry-card",
  name: "Familyboard Pantry Card",
  description: "Vorrats-/Lagerverwaltung mit Barcode-Scanner auf Basis von Grocy.",
  preview: false,
});

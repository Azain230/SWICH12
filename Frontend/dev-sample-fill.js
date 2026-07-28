/* ────────────────────────────────────────────────────────────────────────────
 * DEV / TEST ONLY — sample merchant auto-filler for merchant-kyc-form.html
 *
 * Loaded ONLY when the URL contains ?dev=1 (see the loader in merchant-kyc-form.html).
 * Delete this file + that one loader line before production.
 *
 * Usage:
 *   - Open the form with &dev=1 on the URL → a small "🧪 Sample data" panel appears
 *     bottom-right. Click a preset to fill the whole form, then hit Submit yourself.
 *   - Or from the console:  fillSampleMerchant(SAMPLE_MERCHANTS.sole)
 *                           fillSampleMerchant(SAMPLE_MERCHANTS.pvt, { submit: true })
 *
 * Add your own samples: push objects into SAMPLE_MERCHANTS with the shape below.
 * NOTE: attached documents are tiny placeholder PNGs, so OCR/verification will land
 * on "reject" (nothing real to read). The full pipeline still runs — swap in real
 * CNIC/NTN/utility scans to see a clean verification.
 * ──────────────────────────────────────────────────────────────────────────── */
(function () {
  'use strict';

  // ── Sample presets ─────────────────────────────────────────────────────────
  window.SAMPLE_MERCHANTS = {
    sole: {
      label: 'Sole Proprietor',
      business_type: 'sole_proprietor',
      business_name: 'Al-Fatah General Store (DELETE)',
      ntn: '1234567-8',
      website_url: 'www.alfatah-store.com',
      short_name: 'al-fatah-store-01',
      nature_of_business: 'Grocery Stores And Supermarkets',
      contact_name: 'Rafay Shoaib',
      designation: 'Owner',
      phone: '3001234567',
      head_office_address: 'Plot 12, Block 6, PECHS, Karachi',
      outlet_address: 'Shop 4, Tariq Road, Karachi',
      annual_sales: '12000000',
      average_transaction: '2500',
      branch_name: 'Main Branch',
      branch_code: '0001',
      settlement_account_title: 'Al-Fatah General Store',
      document_contact_email: '',            // '' => use the logged-in email
      iban_account: '0000001123456702',      // 16 digits; check digits computed
      ubos: [{ name: 'Rafay Shoaib', cnic: '42101-1234567-1', email: 'rafay@alfatah.com', phone: '3001234567' }],
    },
    pvt: {
      label: 'Pvt / Public Ltd (SECP)',
      business_type: 'pvt_public_ltd',
      business_name: 'Meridian Technologies (Pvt) Ltd (DELETE)',
      ntn: '4589123-6',
      website_url: 'www.meridiantech.com.pk',
      short_name: 'meridian-tech-01',
      nature_of_business: 'Electronics Stores',
      contact_name: 'Ayesha Khan',
      designation: 'Director',
      phone: '3211234567',
      head_office_address: 'Office 501, Emerald Tower, Clifton Block 5, Karachi',
      outlet_address: '2nd Floor, Dolmen Mall, Clifton, Karachi',
      annual_sales: '85000000',
      average_transaction: '15000',
      branch_name: 'Clifton Branch',
      branch_code: '0042',
      settlement_account_title: 'Meridian Technologies Pvt Ltd',
      document_contact_email: '',
      iban_account: '0000004598761203',
      registration_authority: 'SECP',
      registration_number: '0154892',
      place_of_incorporation: 'Karachi',
      date_of_incorporation: '2016-02-24',
      company_age: 'old',                    // 'young' (<18mo → Form 1) | 'old' (≥18mo → Form A + Form 29)
      ubos: [{ name: 'Ayesha Khan', cnic: '42201-7654321-2', email: 'ayesha@meridiantech.com', phone: '3211234567' }],
      directors: [
        { name: 'Ayesha Khan', cnic: '42201-7654321-2', position: 'director' },
        { name: 'Bilal Ahmed', cnic: '42101-2345678-9', position: 'director' },
      ],
    },
  };

  // ── Helpers ────────────────────────────────────────────────────────────────
  const $ = (id) => document.getElementById(id);
  function setVal(id, v) {
    const el = $(id);
    if (!el || v == null) return false;
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  function setSelect(id, value) {
    const el = $(id);
    if (!el) return;
    let matched = false;
    for (const o of el.options) { if (o.value === value || o.textContent.trim() === value) { el.value = o.value; matched = true; break; } }
    if (!matched && value == null) { /* leave */ }
    else if (!matched) { el.selectedIndex = el.options.length > 1 ? 1 : 0; }   // sensible fallback
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Render text onto a canvas → PNG File. Produces a clean, high-contrast image
  // that RapidOCR reads reliably, so the pipeline extracts real fields instead of
  // reporting "could not be read".
  function makeDocImage(name, lines) {
    return new Promise((res) => {
      const c = document.createElement('canvas');
      c.width = 1100;
      c.height = Math.max(500, 90 + lines.length * 46);
      const x = c.getContext('2d');
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, c.width, c.height);
      x.fillStyle = '#000000';
      lines.forEach((ln, i) => { x.font = (i === 0 ? 'bold 34px Arial' : '30px Arial'); x.fillText(ln, 45, 70 + i * 46); });
      c.toBlob((b) => res(new File([b], name + '.png', { type: 'image/png' })), 'image/png');
    });
  }
  const isoToDMY = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : (s || '01-01-2018'); };

  // The text each document type should carry — using the labels the extractor looks
  // for, populated from the sample so OCR-extracted values MATCH what was entered.
  function docLines(fieldId, m) {
    const u = (m.ubos && m.ubos[0]) || {};
    const people = [...(m.ubos || []), ...(m.directors || [])];
    const f = fieldId;
    if (f.includes('cnic')) {
      const L = ['PAKISTAN NATIONAL IDENTITY CARD'];
      (people.length ? people : [u]).forEach((p, i) => {
        L.push('', `Name: ${p.name || 'Test Person'}`, `Father Name: Muhammad ${(p.name || 'Ali').split(' ')[0]}`,
          `Identity Number: ${p.cnic || '42101-1234567-1'}`, 'Gender: M', 'Date of Birth: 01.01.1990',
          'Date of Issue: 01.01.2018', 'Date of Expiry: 01.01.2028', `Address: ${m.head_office_address || 'Karachi'}`);
      });
      return L;
    }
    if (f.includes('ntn')) return ['NATIONAL TAX NUMBER CERTIFICATE', `Registered Name: ${m.business_name || ''}`, `NTN: ${m.ntn || ''}`, `Address: ${m.head_office_address || ''}`, 'Federal Board of Revenue'];
    if (f === 'certificate_of_incorporation' || f === 'business_registration' || f === 'registration_certificate')
      return ['CERTIFICATE OF INCORPORATION', 'Securities and Exchange Commission of Pakistan', `Company Name: ${m.business_name || ''}`, `Registration Number: ${m.registration_number || ''}`, `CUIN: ${m.registration_number || ''}`, `Date of Incorporation: ${isoToDMY(m.date_of_incorporation)}`, `Place of Incorporation: ${m.place_of_incorporation || ''}`, 'Registration Authority: SECP'];
    if (f === 'moa') return ['MEMORANDUM OF ASSOCIATION', `Company: ${m.business_name || ''}`, `Registration Number: ${m.registration_number || ''}`];
    if (f === 'aoa') return ['ARTICLES OF ASSOCIATION', `Company: ${m.business_name || ''}`, `Registration Number: ${m.registration_number || ''}`];
    if (f === 'form_a') return ['FORM A - ANNUAL RETURN', `Company: ${m.business_name || ''}`, `Registration Number: ${m.registration_number || ''}`];
    if (f === 'form_29') { const L = ['FORM 29 - PARTICULARS OF DIRECTORS', `Company: ${m.business_name || ''}`]; (m.directors || []).forEach((d) => L.push(`Director: ${d.name} CNIC ${d.cnic}`)); return L; }
    if (f === 'form_1') return ['FORM 1 - DECLARATION OF COMPLIANCE', `Company: ${m.business_name || ''}`, `Registration Number: ${m.registration_number || ''}`];
    if (f === 'partnership_deed') return ['PARTNERSHIP DEED', `Firm: ${m.business_name || ''}`];
    if (f === 'form_c') return ['FORM C - REGISTRATION OF FIRM', `Firm: ${m.business_name || ''}`];
    if (f.includes('utility')) return ['ELECTRICITY BILL', `Consumer Name: ${m.business_name || ''}`, `Installation Address: ${m.outlet_address || ''}`, 'Amount Due: PKR 4,500'];
    return [fieldId.toUpperCase(), `Company: ${m.business_name || ''}`];
  }

  async function attachDoc(fieldId, m) {
    const inp = document.querySelector(`.file-upload-input[onchange*="'${fieldId}'"]`);
    if (!inp) return false;
    const file = await makeDocImage(fieldId, docLines(fieldId, m));
    const dt = new DataTransfer();
    dt.items.add(file);
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));      // fires handleFile()
    return true;
  }

  // ISO 7064 MOD-97-10 check digits for a PK IBAN (PK + cc + bankCode + account).
  function ibanCheckDigits(bankCode, account) {
    const s = bankCode + account + 'PK00';
    let num = '';
    for (const ch of s) num += /[A-Z]/i.test(ch) ? (ch.toUpperCase().charCodeAt(0) - 55) : ch;
    let rem = 0;
    for (const d of num) rem = (rem * 10 + Number(d)) % 97;
    return String(98 - rem).padStart(2, '0');
  }

  // ── The filler ─────────────────────────────────────────────────────────────
  window.fillSampleMerchant = async function (m, opts = {}) {
    if (!m) { console.warn('[dev-fill] no sample provided'); return; }

    // 1. Business type first (reveals type-specific fields + doc section).
    setSelect('business_type', m.business_type);

    // 2. Common text fields.
    ['business_name', 'ntn', 'website_url', 'short_name', 'contact_name', 'designation', 'phone',
     'head_office_address', 'outlet_address', 'city', 'annual_sales', 'average_transaction',
     'branch_name', 'branch_code', 'settlement_account_title'].forEach((k) => setVal(k, m[k]));
    setVal('document_contact_email', m.document_contact_email || $('email')?.value || '');
    setSelect('province', m.province);
    if ($('filer_status')) setSelect('filer_status', m.filer_status || $('filer_status').options[1]?.value);
    if ($('goods_or_services')) setSelect('goods_or_services', m.goods_or_services || $('goods_or_services').options[1]?.value);

    // 3. Nature of business. Set the visible search box's text directly (NOT via an
    // input event — that fires the combo handler which blanks the hidden value), then
    // set the hidden field the form actually submits.
    if (m.nature_of_business) {
      const s = $('nob-search'); if (s) s.value = m.nature_of_business;
      setVal('nature_of_business', m.nature_of_business);
    }

    // 4. SECP incorporation fields (Pvt/Public Ltd registered with SECP).
    if (m.registration_authority) setSelect('registration_authority', m.registration_authority);
    setVal('registration_number', m.registration_number);
    setVal('place_of_incorporation', m.place_of_incorporation);
    setVal('date_of_incorporation', m.date_of_incorporation);

    // 5. UBOs.
    (m.ubos || []).forEach((u, i) => {
      const rows = document.querySelectorAll('.ubo-row');
      if (i >= rows.length && typeof addUboRow === 'function') addUboRow();
      const row = document.querySelectorAll('.ubo-row')[i];
      if (!row) return;
      const id = row.id.replace('ubo-row-', '');
      setVal('ubo-name-' + id, u.name); setVal('ubo-email-' + id, u.email); setVal('ubo-phone-' + id, u.phone);
      const c = $('ubo-cnic-' + id); if (c && u.cnic) { c.value = u.cnic; c.dispatchEvent(new Event('input', { bubbles: true })); }
    });

    // 6. Directors / partners (Pvt/Public Ltd).
    (m.directors || []).forEach((d) => {
      if (typeof addDirectorRow === 'function') addDirectorRow(d);
    });

    // 7. Company age radio (drives Form 1 vs Form A + Form 29).
    if (m.company_age) {
      const r = document.querySelector(`input[name="company_age"][value="${m.company_age}"]`);
      if (r) { r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); }
    }

    // 8. Bank + valid IBAN via the builder.
    const bank = $('settlement_bank_name');
    if (bank) {
      for (const o of bank.options) { if (o.value && o.value !== 'Other') { bank.value = o.value; break; } }
      bank.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const code = ($('iban-bank')?.textContent || '').trim();
    const acct = m.iban_account || '0000001123456702';
    const ic = $('iban-check'), ia = $('iban-account');
    if (ic && ia && /^[A-Z]{4}$/.test(code)) {
      ic.disabled = false; ia.disabled = false;
      ic.value = ibanCheckDigits(code, acct); ic.dispatchEvent(new Event('input', { bubbles: true }));
      ia.value = acct; ia.dispatchEvent(new Event('input', { bubbles: true }));
    }

    // 9. Documents — generate a readable image for every upload slot visible for
    // this type and attach it (awaited, because the images render asynchronously).
    const sec = $('docs-' + m.business_type);
    const attached = [];
    if (sec) {
      const targets = [];
      sec.querySelectorAll('.file-upload-input').forEach((inp) => {
        const row = inp.closest('.field-row');
        if (row && getComputedStyle(row).display === 'none') return;   // skip hidden conditional forms
        const mm = (inp.getAttribute('onchange') || '').match(/handleFile\(this,'([^']+)'/);
        if (mm) targets.push(mm[1]);
      });
      for (const fieldId of targets) { if (await attachDoc(fieldId, m)) attached.push(fieldId); }
    }

    console.log('[dev-fill] filled sample:', m.label || m.business_name, '| docs:', attached.join(', '));

    if (opts.submit) {
      const cont = [...document.querySelectorAll('button')].find((b) => /Continue to documents/i.test(b.textContent));
      cont && cont.click();
      await new Promise((r) => setTimeout(r, 400));
      const sub = [...document.querySelectorAll('button')].find((b) => /Submit application/i.test(b.textContent));
      sub && sub.click();
    }
    return attached;
  };

  // ── Floating dev panel ─────────────────────────────────────────────────────
  function buildPanel() {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:99999;background:#15171c;border:1px solid #2a2f3a;border-radius:12px;padding:12px 14px;box-shadow:0 8px 30px rgba(0,0,0,.5);font:13px system-ui,sans-serif;color:#f5f6f8;max-width:230px';
    box.innerHTML = '<div style="font-weight:700;margin-bottom:8px;letter-spacing:.3px">🧪 Sample data <span style="opacity:.5;font-weight:400">(dev)</span></div>';
    Object.keys(window.SAMPLE_MERCHANTS).forEach((key) => {
      const m = window.SAMPLE_MERCHANTS[key];
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:5px;margin:5px 0;align-items:stretch';

      // "Fill" — populate the form for review, no submit.
      const fill = document.createElement('button');
      fill.type = 'button';
      fill.textContent = 'Fill: ' + (m.label || key);
      fill.title = 'Populate the form (review, then submit manually)';
      fill.style.cssText = 'flex:1;padding:8px 10px;border:1px solid #2a6ff0;border-radius:8px;background:#12203a;color:#7fb0ff;cursor:pointer;font:600 12px system-ui,sans-serif;text-align:left';
      fill.onclick = () => window.fillSampleMerchant(m);

      // "⚡" — one-click fill + submit (populates and submits the application).
      const go = document.createElement('button');
      go.type = 'button';
      go.textContent = '⚡';
      go.title = 'Fill + Submit (one click) — creates the application';
      go.style.cssText = 'width:34px;flex:none;border:1px solid #16a34a;border-radius:8px;background:#0f2a1a;color:#4ade80;cursor:pointer;font:600 14px system-ui,sans-serif';
      go.onclick = async () => {
        go.disabled = true; go.textContent = '…';
        try { await window.fillSampleMerchant(m, { submit: true }); go.textContent = '✓'; }
        catch (e) { go.textContent = '✕'; console.error('[dev-fill] submit failed', e); }
      };

      row.appendChild(fill); row.appendChild(go);
      box.appendChild(row);
    });
    const hint = document.createElement('div');
    hint.style.cssText = 'margin-top:6px;opacity:.55;font-size:11px;line-height:1.35';
    hint.innerHTML = '<b>Fill</b> = populate & review · <b>⚡</b> = one-click fill + submit';
    box.appendChild(hint);
    document.body.appendChild(box);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildPanel);
  else buildPanel();
})();

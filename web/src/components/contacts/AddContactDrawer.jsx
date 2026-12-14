import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Drawer, Toast } from '../ui/Primitives.jsx';
import { TagSelectChips } from '../tags/TagSelectChips.jsx';
import { MobileNumberField } from './MobileNumberField.jsx';
import { CityCountryField } from './CityCountryField.jsx';
import { contactsApi, lookupApi } from '../../lib/api.js';
import { mergeContactsCache } from '../../lib/contactsCache.js';
import { isMobileValid } from '../../lib/phone.js';
import { e164FromDraft } from '../../lib/contactDraft.js';
import { citiesForCountry } from '../../lib/locations.js';
import { hasCollaborationPreference, COLLABORATION_PREFERENCE_ERROR, draftWithOpenToPaid, showIndicativeRates, indicativeRatesPayload, INDICATIVE_RATE_FIELDS } from '../../lib/collaborationPrefs.js';

const RATE_LABELS = {
  reel_rate: 'Reel',
  story_rate: 'Story',
  post_rate: 'Post',
  other_rate: 'Other',
};

function rateToPayload(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const EMPTY = {
  full_name: '',
  mobile_country_code: 'IN',
  mobile_number: '',
  country: 'IN',
  city: '',
  instagram_url: '',
  classification: '',
  primary_category_id: '',
  open_to_paid: false,
  open_to_barter: false,
  reel_rate: '',
  story_rate: '',
  post_rate: '',
  other_rate: '',
  tag_ids: [],
};

/** Single contact-creation drawer — find-and-match essentials only. */
export function AddContactDrawer({ open, onClose, onSaved }) {
  const navigate = useNavigate();
  const [form, setForm] = useState(EMPTY);
  const [duplicate, setDuplicate] = useState(null);
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [toast, setToast] = useState(null);
  const [tagOptions, setTagOptions] = useState([]);
  const [cityOptions, setCityOptions] = useState([]);
  const [categoryOptions, setCategoryOptions] = useState([]);

  useEffect(() => {
    if (!open) return;
    setForm(EMPTY);
    setSubmitted(false);
    setDuplicate(null);
    Promise.all([
      lookupApi.tags().catch(() => []),
      lookupApi.cities().catch(() => []),
      lookupApi.categories().catch(() => []),
    ]).then(([tags, cities, categories]) => {
      setTagOptions(Array.isArray(tags) ? tags : []);
      setCityOptions(Array.isArray(cities) ? cities : []);
      setCategoryOptions(Array.isArray(categories) ? categories : []);
    });
  }, [open]);

  function updateField(key, value) {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (key === 'mobile_number' || key === 'mobile_country_code') setDuplicate(null);
    // The city list follows the country picked in the mobile field.
    if (key === 'mobile_country_code') updateCountry(value);
  }

  function updateCountry(countryCode) {
    setForm((prev) => {
      const stillValid = citiesForCountry(cityOptions, countryCode)
        .some((c) => c.name === prev.city);
      return {
        ...prev,
        country: countryCode,
        city: stillValid ? prev.city : '',
      };
    });
  }

  async function checkDuplicate() {
    const e164 = e164FromDraft(form);
    if (!e164) {
      setDuplicate(null);
      return;
    }
    try {
      const match = await contactsApi.lookupMobile(e164, form.mobile_country_code);
      setDuplicate(match ?? null);
    } catch {
      setDuplicate(null);
    }
  }

  function openExisting() {
    if (!duplicate) return;
    onClose();
    navigate(`/contacts/${duplicate.id}`);
  }

  const mobileValid = isMobileValid(form.mobile_number, form.mobile_country_code);
  const preferenceValid = hasCollaborationPreference(form.open_to_paid, form.open_to_barter);
  const cityValid = Boolean(form.city);
  const instagramValid = Boolean(form.instagram_url.trim());
  const categoryValid = Boolean(form.primary_category_id);
  const tagsValid = form.tag_ids.length > 0;
  const canSave = form.full_name.trim() && mobileValid && !duplicate && preferenceValid
    && cityValid && instagramValid && categoryValid && tagsValid;
  const errText = (msg) => <p className="mt-1 text-2xs text-red-700">{msg}</p>;

  async function handleSave() {
    if (saving) return;
    setSubmitted(true);
    if (!canSave) {
      if (!preferenceValid) setToast(COLLABORATION_PREFERENCE_ERROR);
      return;
    }

    setSaving(true);
    try {
      const body = {
        full_name: form.full_name.trim(),
        mobile_number: form.mobile_number.trim(),
        mobile_country_code: form.mobile_country_code,
        instagram_url: form.instagram_url.trim() || null,
        city: form.city || null,
        country: form.country,
        classification: form.classification || null,
        primary_category_id: form.primary_category_id || null,
        open_to_paid: form.open_to_paid,
        open_to_barter: form.open_to_barter,
        ...indicativeRatesPayload(form.open_to_paid, form, rateToPayload),
        tag_ids: form.tag_ids,
      };

      const result = await contactsApi.create(body);
      mergeContactsCache([result.contact]);
      setToast(`${result.contact.full_name} added`);
      onSaved?.(result.contact);
      onClose();
    } catch (err) {
      if (err.status === 409) {
        const existing = err.data?.existing ?? null;
        if (existing) setDuplicate(existing);
        setToast('That mobile number already belongs to an existing contact');
      } else {
        setToast(err.message ?? 'Could not save contact');
      }
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;

  return (
    <>
      <Drawer
        open={open}
        title="Add contact"
        onClose={onClose}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
            <button type="button" className="btn-primary" disabled={saving} onClick={handleSave}>
              Add contact
            </button>
          </div>
        }
      >
        <div className="space-y-4">
          <label className="block text-2xs text-ink-secondary">
            Full name *
            <input
              className={`input-field mt-1 ${submitted && !form.full_name.trim() ? 'input-error' : ''}`}
              value={form.full_name}
              onChange={(e) => updateField('full_name', e.target.value)}
            />
            {submitted && !form.full_name.trim() && <p className="mt-1 text-2xs text-red-700">Full name is required</p>}
          </label>

          <label className="block text-2xs text-ink-secondary">
            Mobile *
            <div className={`mt-1 ${submitted && !mobileValid ? 'rounded-md ring-1 ring-red-500' : ''}`}>
              <MobileNumberField
                countryCode={form.mobile_country_code}
                nationalNumber={form.mobile_number}
                onCountryChange={(code) => updateField('mobile_country_code', code)}
                onNumberChange={(value) => updateField('mobile_number', value)}
                onBlur={checkDuplicate}
              />
            </div>
            {submitted && !mobileValid && (
              <p className="mt-1 text-2xs text-red-700">
                {form.mobile_number.trim() ? 'Enter a valid mobile number' : 'Mobile number is required'}
              </p>
            )}
          </label>

          {duplicate && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-2xs text-amber-900">
              <p>
                This mobile number already belongs to <strong>{duplicate.full_name}</strong>. Open the
                existing contact instead of creating a new one.
              </p>
              <button type="button" className="btn-primary mt-2" onClick={openExisting}>
                Use existing contact →
              </button>
            </div>
          )}

          <label className="block text-2xs text-ink-secondary">
            City *
            <div className={`mt-1 ${submitted && !cityValid ? 'rounded-md ring-1 ring-red-500' : ''}`}>
              <CityCountryField
                countryCode={form.mobile_country_code}
                city={form.city}
                cities={cityOptions}
                hideCountry
                onCountryChange={updateCountry}
                onCityChange={(value) => updateField('city', value)}
              />
            </div>
            {submitted && !cityValid && errText('City is required')}
          </label>

          <label className="block text-2xs text-ink-secondary">
            Instagram URL *
            <input
              className={`input-field mt-1 ${submitted && !instagramValid ? 'input-error' : ''}`}
              value={form.instagram_url}
              onChange={(e) => updateField('instagram_url', e.target.value)}
            />
            {submitted && !instagramValid && errText('Instagram URL is required')}
          </label>

          <label className="block text-2xs text-ink-secondary">
            Primary category *
            <select
              className={`input-field mt-1 ${submitted && !categoryValid ? 'input-error' : ''}`}
              value={form.primary_category_id}
              onChange={(e) => updateField('primary_category_id', e.target.value)}
            >
              <option value="">— Select category —</option>
              {categoryOptions.map((cat) => (
                <option key={cat.id} value={cat.id}>{cat.name}</option>
              ))}
            </select>
            {submitted && !categoryValid && errText('Primary category is required')}
          </label>

          <div className="text-2xs text-ink-secondary">Collaboration preference * (choose at least one)</div>
          <div className={`flex flex-wrap gap-4 ${submitted && !preferenceValid ? 'rounded-md ring-1 ring-red-500 p-1.5' : ''}`}>
            <label className="flex items-center gap-2 text-2xs text-ink-secondary">
              <input
                type="checkbox"
                checked={form.open_to_barter}
                onChange={(e) => updateField('open_to_barter', e.target.checked)}
              />
              Open to barter
            </label>
            <label className="flex items-center gap-2 text-2xs text-ink-secondary">
              <input
                type="checkbox"
                checked={form.open_to_paid}
                onChange={(e) => setForm((f) => draftWithOpenToPaid(f, e.target.checked))}
              />
              Open to paid
            </label>
          </div>
          {submitted && !preferenceValid && (
            <p className="text-2xs text-red-700">{COLLABORATION_PREFERENCE_ERROR}</p>
          )}

          {showIndicativeRates(form.open_to_paid) && (
            <div>
              <p className="text-2xs text-ink-tertiary">
                Indicative rates (optional — current rates only, not historical)
              </p>
              <div className="mt-2 grid gap-3 sm:grid-cols-2">
                {INDICATIVE_RATE_FIELDS.map((key) => (
                  <label key={key} className="block text-2xs text-ink-secondary">
                    {RATE_LABELS[key]}
                    <input
                      className="input-field mt-1"
                      type="number"
                      min={0}
                      value={form[key]}
                      onChange={(e) => updateField(key, e.target.value)}
                      placeholder="₹"
                    />
                  </label>
                ))}
              </div>
            </div>
          )}

          <div>
            <div className="text-2xs text-ink-secondary">Tags *</div>
            <div className={`mt-1 ${submitted && !tagsValid ? 'rounded-md ring-1 ring-red-500 p-1' : ''}`}>
              <TagSelectChips
                tags={tagOptions}
                allowedTypes={['influencer']}
                selectedIds={form.tag_ids}
                onChange={(ids) => updateField('tag_ids', ids)}
              />
            </div>
            {submitted && !tagsValid && errText('Select at least one tag')}
          </div>
        </div>
      </Drawer>
      {toast && <Toast message={toast} onClose={() => setToast(null)} />}
    </>
  );
}

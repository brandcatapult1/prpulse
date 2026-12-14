import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Drawer } from '../ui/Primitives.jsx';
import { brandsApi, campaignsApi, lookupApi } from '../../lib/api.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { TagSelectChips } from '../tags/TagSelectChips.jsx';
import {
  CAMPAIGN_TYPES,
  campaignSchedulePayload,
  parseTargetCollaborationsInput,
  parseTermMonthsInput,
  targetCollaborationsLabel,
  validateCampaignSchedule,
  validateCampaignTarget,
  validateTermMonths,
} from '../../lib/campaignTypes.js';
import { toDateInputValue } from '../../lib/dates.js';

function emptyForm(defaultManagerIds = []) {
  return {
    campaign_name: '',
    brand_id: '',
    campaign_type: 'project',
    start_date: '',
    end_date: '',
    term_months: '',
    target_collaborations: '',
    status: 'draft',
    manager_ids: defaultManagerIds,
    tag_ids: [],
  };
}

/** The saved values of a campaign, in the shape the form edits. */
function formFromCampaign(campaign) {
  return {
    campaign_name: campaign.campaign_name ?? '',
    brand_id: campaign.brand_id ?? '',
    campaign_type: campaign.campaign_type ?? '',
    start_date: toDateInputValue(campaign.start_date),
    end_date: toDateInputValue(campaign.end_date),
    term_months: campaign.term_months != null ? String(campaign.term_months) : '',
    target_collaborations: campaign.target_collaborations != null ? String(campaign.target_collaborations) : '',
    status: campaign.status ?? 'draft',
    manager_ids: (campaign.managers ?? []).map((m) => String(m.id)),
    tag_ids: (campaign.tags ?? []).map((t) => t.id),
  };
}

const idList = (ids) => ids.map(String).sort().join(',');

/** Only what differs from the saved campaign, so an unrelated edit never touches dates or managers. */
function changedFields(form, saved) {
  const body = {};
  if (form.campaign_name.trim() !== saved.campaign_name) body.campaign_name = form.campaign_name.trim();
  if (form.brand_id !== saved.brand_id) body.brand_id = form.brand_id;
  if (form.campaign_type !== saved.campaign_type) body.campaign_type = form.campaign_type;
  if (form.start_date !== saved.start_date) body.start_date = form.start_date || null;
  if (form.campaign_type === 'project' && form.end_date !== saved.end_date) body.end_date = form.end_date || null;
  if (form.campaign_type === 'monthly' && form.term_months !== saved.term_months) {
    body.term_months = parseTermMonthsInput(form.term_months);
  }
  if (form.target_collaborations !== saved.target_collaborations) {
    body.target_collaborations = parseTargetCollaborationsInput(form.target_collaborations);
  }
  if (form.status !== saved.status) body.status = form.status;
  if (idList(form.manager_ids) !== idList(saved.manager_ids)) body.manager_ids = form.manager_ids;
  if (idList(form.tag_ids) !== idList(saved.tag_ids)) body.tag_ids = form.tag_ids;
  return body;
}

const CREATE_STATUSES = ['draft', 'active'];
const EDIT_STATUSES = ['draft', 'active', 'paused', 'completed', 'archived'];
const ONLY_SENIOR = 'Only Admins and Senior Managers can change this';

function LockNote({ text }) {
  return text ? <p className="mt-1 text-[10px] text-ink-tertiary">{text}</p> : null;
}

function FieldLabel({ children }) {
  return <span className="text-2xs font-medium text-ink-secondary">{children}</span>;
}

/** One form for creating and editing: pass `campaign` to edit it (values filled in from what is saved). */
export function CampaignFormDrawer({ open, onClose, onCreated, campaign = null, onSaved }) {
  const { user } = useAuth();
  const editing = Boolean(campaign);
  const saved = editing ? formFromCampaign(campaign) : null;
  const [form, setForm] = useState(() => emptyForm());
  const [brands, setBrands] = useState([]);
  const [managers, setManagers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [submitted, setSubmitted] = useState(false);
  const [tagOptions, setTagOptions] = useState([]);

  const isMonthly = form.campaign_type === 'monthly';

  // Editing rules (the server enforces the same ones).
  const isAdminUser = user?.role === 'admin';
  const isSenior = isAdminUser || user?.role === 'senior_manager';
  const creators = campaign?.edit_state?.creator_count ?? 0;
  const counted = campaign?.edit_state?.counted_count ?? 0;
  const fixedByCreators = (value) => (!editing ? null
    : !isSenior ? ONLY_SENIOR
      : creators > 0 && value ? 'Locked: creators have already been added to this campaign' : null);
  const brandLock = fixedByCreators(saved?.brand_id);
  // An Admin may change the type at any time; the cycles are then rebuilt.
  const typeLock = isAdminUser ? null : fixedByCreators(saved?.campaign_type);
  const typeWarning = editing && creators > 0 && saved.campaign_type && form.campaign_type !== saved.campaign_type
    ? `This campaign has creators${counted > 0 ? ' and counted collaborations' : ''}. Saving rebuilds the report cycles, so past counts and client reports can change.`
    : null;
  const startLock = !editing ? null
    : !isSenior ? ONLY_SENIOR
      : counted > 0 && saved.start_date ? 'Locked: a collaboration has already counted on this campaign' : null;
  const endLock = editing && !isSenior ? ONLY_SENIOR : null;
  const monthsLock = editing && !isAdminUser ? 'Only an Admin can change the number of months' : null;
  const monthlyBlocked = editing && !isAdminUser && saved.campaign_type !== 'monthly';

  // An older campaign saved without a type or dates can still be edited without filling them in.
  const scheduleTouched = !editing
    || ['campaign_type', 'start_date', 'end_date'].some((key) => form[key] !== saved[key]);
  const scheduleRequired = scheduleTouched || Boolean(saved?.campaign_type && saved?.start_date);
  const scheduleError = scheduleRequired ? validateCampaignSchedule(form) : null;
  const startError = form.start_date || !scheduleRequired ? null : 'Start date is required';
  let endError = null;
  if (!isMonthly && scheduleRequired) {
    if (!form.end_date) endError = 'End date is required for one-time projects';
    else if (form.start_date && form.end_date < form.start_date) endError = 'End date must be on or after the start date';
  }
  const showErr = (msg) => (submitted && msg ? <p className="mt-1 text-2xs text-red-700">{msg}</p> : null);
  const targetError = validateCampaignTarget(form);
  const termMonthsError = monthsLock ? null : validateTermMonths(form);
  const canSave =
    form.campaign_name.trim()
    && form.brand_id
    && form.manager_ids.length > 0
    && !scheduleError
    && !targetError
    && !termMonthsError;

  useEffect(() => {
    if (!open) return;
    const defaultManagerIds = user?.id ? [user.id] : [];
    setForm(campaign ? formFromCampaign(campaign) : emptyForm(defaultManagerIds));
    setError(null);
    setSubmitted(false);
    setLoading(true);

    Promise.all([
      brandsApi.list().catch(() => []),
      campaignsApi.assignableManagers().catch(() => []),
      lookupApi.tags().catch(() => []),
    ])
      .then(([brandData, managerData, tags]) => {
        setBrands(Array.isArray(brandData) ? brandData : []);
        setTagOptions(Array.isArray(tags) ? tags : []);
        const list = Array.isArray(managerData) ? managerData : [];
        setManagers(list);
        setForm((f) => {
          // When editing, keep the saved managers (including any no longer assignable).
          if (campaign) return f;
          const validIds = new Set(list.map((m) => String(m.id)));
          const kept = f.manager_ids.filter((id) => validIds.has(String(id)));
          if (kept.length > 0) return { ...f, manager_ids: kept };
          if (user?.id && validIds.has(String(user.id))) {
            return { ...f, manager_ids: [user.id] };
          }
          return { ...f, manager_ids: list[0] ? [list[0].id] : [] };
        });
      })
      .finally(() => setLoading(false));
  }, [open, user?.id, campaign]);

  // Keep the end date and months while switching, so switching back loses nothing.
  // Only the fields that belong to the chosen type are shown, checked and saved.
  function setType(nextType) {
    setForm((f) => ({ ...f, campaign_type: nextType }));
  }

  function toggleManager(managerId) {
    const id = String(managerId);
    setForm((f) => {
      const has = f.manager_ids.some((x) => String(x) === id);
      if (has) {
        const next = f.manager_ids.filter((x) => String(x) !== id);
        return { ...f, manager_ids: next };
      }
      return { ...f, manager_ids: [...f.manager_ids, managerId] };
    });
  }

  async function handleSave() {
    if (saving) return;
    setSubmitted(true);
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      if (editing) {
        const body = changedFields(form, saved);
        if (Object.keys(body).length === 0) {
          onClose();
          return;
        }
        onSaved?.(await campaignsApi.update(campaign.id, body));
        onClose();
        return;
      }
      const created = await campaignsApi.create({
        campaign_name: form.campaign_name.trim(),
        brand_id: form.brand_id,
        target_collaborations: parseTargetCollaborationsInput(form.target_collaborations),
        term_months: isMonthly ? parseTermMonthsInput(form.term_months) : null,
        status: form.status,
        manager_ids: form.manager_ids,
        tag_ids: form.tag_ids,
        ...campaignSchedulePayload(form),
      });
      onCreated?.(created);
      onClose();
    } catch (err) {
      setError(err.message ?? (editing ? 'Could not save the campaign' : 'Could not create campaign'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Drawer
      open={open}
      title={editing ? 'Edit campaign' : 'New campaign'}
      onClose={onClose}
      mobileSheet
      footer={
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="button" className="btn-primary" onClick={handleSave} disabled={saving}>
            {editing ? (saving ? 'Saving…' : 'Save changes') : (saving ? 'Creating…' : 'Create campaign')}
          </button>
        </div>
      }
    >
      <div className="space-y-3.5">
        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-2xs text-red-800">
            {error}
          </div>
        )}

        <label className="block">
          <FieldLabel>Campaign name *</FieldLabel>
          <input
            className={`input-field mt-1 ${submitted && !form.campaign_name.trim() ? 'input-error' : ''}`}
            value={form.campaign_name}
            onChange={(e) => setForm((f) => ({ ...f, campaign_name: e.target.value }))}
            placeholder="e.g. Summer Menu Push"
            autoFocus
          />
          {showErr(form.campaign_name.trim() ? null : 'Campaign name is required')}
        </label>

        <label className="block">
          <FieldLabel>Brand *</FieldLabel>
          {loading ? (
            <p className="mt-1 text-2xs text-ink-tertiary">Loading…</p>
          ) : brands.length === 0 ? (
            <p className="mt-1 text-2xs text-ink-secondary">
              Add a brand first on the{' '}
              <Link to="/brands" className="text-brand hover:underline" onClick={onClose}>
                Brands
              </Link>{' '}
              page.
            </p>
          ) : (
            <select
              className={`input-field mt-1 ${submitted && !form.brand_id ? 'input-error' : ''} ${brandLock ? 'opacity-60' : ''}`}
              disabled={Boolean(brandLock)}
              value={form.brand_id}
              onChange={(e) => setForm((f) => ({ ...f, brand_id: e.target.value }))}
            >
              <option value="">Select brand…</option>
              {editing && campaign.brand_id && !brands.some((b) => b.id === campaign.brand_id) && (
                <option value={campaign.brand_id}>{campaign.brand_name}</option>
              )}
              {brands.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.brand_name}
                </option>
              ))}
            </select>
          )}
          {showErr(form.brand_id ? null : 'Select a brand')}
          <LockNote text={brandLock} />
        </label>

        <div>
          <FieldLabel>Campaign type{scheduleRequired ? ' *' : ''}</FieldLabel>
          <div className="mt-1 flex rounded-md border border-line/80 p-0.5">
            {CAMPAIGN_TYPES.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                onClick={() => setType(value)}
                disabled={Boolean(typeLock) || (value === 'monthly' && monthlyBlocked)}
                className={`flex-1 rounded px-2 py-1.5 text-2xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                  form.campaign_type === value
                    ? 'bg-ink text-white'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <LockNote text={typeLock ?? (monthlyBlocked ? 'Only an Admin can change a campaign to monthly' : null)} />
          {typeWarning && <p className="mt-1 text-2xs font-medium text-amber-700">{typeWarning}</p>}
        </div>

        <div className={isMonthly ? 'block' : 'grid grid-cols-2 gap-3'}>
          <label className="block">
            <FieldLabel>Start date{scheduleRequired ? ' *' : ''}</FieldLabel>
            <input
              type="date"
              className={`input-field mt-1 ${submitted && startError ? 'input-error' : ''} ${startLock ? 'opacity-60' : ''}`}
              disabled={Boolean(startLock)}
              value={form.start_date}
              onChange={(e) => setForm((f) => ({ ...f, start_date: e.target.value }))}
            />
            {showErr(startError)}
            <LockNote text={startLock ?? (editing && form.start_date !== saved.start_date ? 'Saving rebuilds the report cycles from this date' : null)} />
          </label>
          {!isMonthly && (
            <label className="block">
              <FieldLabel>End date{scheduleRequired ? ' *' : ''}</FieldLabel>
              <input
                type="date"
                className={`input-field mt-1 ${submitted && endError ? 'input-error' : ''} ${endLock ? 'opacity-60' : ''}`}
                disabled={Boolean(endLock)}
                min={form.start_date || undefined}
                value={form.end_date}
                onChange={(e) => setForm((f) => ({ ...f, end_date: e.target.value }))}
              />
              {showErr(endError)}
              <LockNote text={endLock} />
            </label>
          )}
        </div>

        <div>
          <FieldLabel>Account managers *</FieldLabel>
          <p className="mt-0.5 text-[10px] text-ink-tertiary">
            Who can see and run this campaign
          </p>
          {loading ? (
            <p className="mt-1 text-2xs text-ink-tertiary">Loading team…</p>
          ) : managers.length === 0 ? (
            <p className="mt-1 text-2xs text-ink-tertiary">No managers available</p>
          ) : (
            <div className={`mt-1.5 max-h-32 space-y-1 overflow-y-auto rounded-md border p-2 ${submitted && form.manager_ids.length === 0 ? 'border-red-500' : 'border-line/80'}`}>
              {managers.map((m) => {
                const checked = form.manager_ids.some((id) => String(id) === String(m.id));
                const isSelf = String(m.id) === String(user?.id);
                const lockedSelf = editing && isSelf && user?.role === 'campaign_manager';
                return (
                  <label
                    key={m.id}
                    className={`flex items-center gap-2 rounded px-1 py-0.5 text-2xs text-ink ${lockedSelf ? 'opacity-70' : 'cursor-pointer hover:bg-canvas/80'}`}
                  >
                    <input
                      type="checkbox"
                      className="rounded border-line text-brand focus:ring-brand/30"
                      checked={checked}
                      disabled={lockedSelf}
                      onChange={() => toggleManager(m.id)}
                    />
                    <span>{m.full_name}{editing && isSelf ? ' (you)' : ''}</span>
                  </label>
                );
              })}
            </div>
          )}
          {showErr(form.manager_ids.length ? null : 'Select at least one account manager')}
        </div>

        {isMonthly && (
          <label className="block">
            <FieldLabel>Number of months{monthsLock ? '' : ' *'}</FieldLabel>
            <p className="mt-0.5 text-[10px] text-ink-tertiary">
              How long this monthly retainer runs
            </p>
            <input
              type="number"
              min="1"
              step="1"
              className={`input-field mt-1 ${submitted && termMonthsError ? 'input-error' : ''} ${monthsLock ? 'opacity-60' : ''}`}
              disabled={Boolean(monthsLock)}
              value={form.term_months}
              onChange={(e) => setForm((f) => ({ ...f, term_months: e.target.value }))}
              placeholder="e.g. 6"
            />
            <LockNote text={monthsLock} />
            {submitted && termMonthsError && (
              <p className="mt-1 text-2xs text-red-700">{termMonthsError}</p>
            )}
          </label>
        )}

        <label className="block">
          <FieldLabel>{targetCollaborationsLabel(form.campaign_type)} *</FieldLabel>
          <input
            type="number"
            min="0"
            className={`input-field mt-1 ${submitted && targetError ? 'input-error' : ''}`}
            value={form.target_collaborations}
            onChange={(e) => setForm((f) => ({ ...f, target_collaborations: e.target.value }))}
            placeholder="Required"
          />
          {submitted && targetError && (
            <p className="mt-1 text-2xs text-red-700">{targetError}</p>
          )}
        </label>

        <label className="block">
          <FieldLabel>Status</FieldLabel>
          <select
            className="input-field mt-1"
            value={form.status}
            onChange={(e) => setForm((f) => ({ ...f, status: e.target.value }))}
          >
            {(editing ? EDIT_STATUSES : CREATE_STATUSES).map((value) => (
              <option key={value} value={value}>{value.charAt(0).toUpperCase() + value.slice(1)}</option>
            ))}
          </select>
        </label>

        <div>
          <FieldLabel>Campaign tags</FieldLabel>
          <p className="mt-0.5 text-[10px] text-ink-tertiary">
            Propagate to creators when they complete a counted collaboration.
          </p>
          <div className="mt-1.5">
            <TagSelectChips
              tags={tagOptions}
              allowedTypes={['campaign']}
              appliedTags={campaign?.tags ?? []}
              selectedIds={form.tag_ids}
              onChange={(tag_ids) => setForm((f) => ({ ...f, tag_ids }))}
            />
          </div>
        </div>
      </div>
    </Drawer>
  );
}

export const AddCampaignModal = CampaignFormDrawer;

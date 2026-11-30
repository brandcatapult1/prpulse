import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { DataTable, ListPagination } from '../components/ui/DataKit.jsx';
import { PageHeader } from '../components/ui/PageHeader.jsx';
import { AddContactDrawer } from '../components/contacts/AddContactDrawer.jsx';
import { ContactBatchActionBar } from '../components/contacts/ContactBatchActionBar.jsx';
import { ContactFilters } from '../components/contacts/ContactFilters.jsx';
import { Pill, statusTone } from '../lib/format.jsx';
import { formatContactStatus } from '../lib/contactLifecycle.js';
import { SystemLabelPills } from '../components/contacts/SystemLabelPills.jsx';
import { MODULES } from '../lib/modules.js';
import { contactsApi, lookupApi } from '../lib/api.js';
import { setContactsCache } from '../lib/contactsCache.js';
import { canBulkImport } from '../lib/csvImport.js';
import { CONTACT_PAGE_FILTER_DEFAULTS } from '../lib/contactFilters.js';
import { formatClassification } from '../lib/classifications.js';
import { useAuth } from '../context/AuthContext.jsx';

const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 300;
const LIST_STATE_KEY = 'prpulse.contacts.listState';

// Page, search and filters survive opening a contact and coming back, so you
// land on the page you left instead of page 1. Per-tab, cleared on tab close.
function loadListState() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(LIST_STATE_KEY) ?? 'null');
    if (!saved || typeof saved !== 'object') return null;
    return {
      page: Number.isInteger(saved.page) && saved.page > 0 ? saved.page : 1,
      query: typeof saved.query === 'string' ? saved.query : '',
      filters: { ...CONTACT_PAGE_FILTER_DEFAULTS, ...(saved.filters ?? {}) },
    };
  } catch {
    return null;
  }
}

function saveListState(state) {
  try {
    sessionStorage.setItem(LIST_STATE_KEY, JSON.stringify(state));
  } catch {
    // storage unavailable — list just opens on page 1 next time
  }
}

/** Followers in K with up to two decimals from 1,000 (1K, 101.66K), in L (lakh) from 10,00,000 (10.34L); exact below 1,000. */
function formatFollowers(n) {
  if (n == null) return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  const trim = (x) => String(Number(x.toFixed(2)));
  if (v >= 1_000_000) return `${trim(v / 100_000)}L`;
  if (v >= 1_000) return `${trim(v / 1_000)}K`;
  return String(v);
}

export function ContactsPage() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const canImport = canBulkImport(user?.role);
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [saved] = useState(loadListState);
  const [page, setPage] = useState(saved?.page ?? 1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [addOpen, setAddOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);
  const [query, setQuery] = useState(saved?.query ?? '');
  const [debouncedQuery, setDebouncedQuery] = useState(saved?.query ?? '');
  const [filters, setFilters] = useState(saved?.filters ?? CONTACT_PAGE_FILTER_DEFAULTS);
  const [tagOptions, setTagOptions] = useState([]);
  const [cityOptions, setCityOptions] = useState([]);
  const [categoryOptions, setCategoryOptions] = useState([]);

  const includeArchived = filters.status === 'archived' || filters.status === 'all';

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    Promise.all([
      lookupApi.tags().catch(() => []),
      lookupApi.cities().catch(() => []),
      lookupApi.categories().catch(() => []),
    ]).then(([tags, cities, categories]) => {
      setTagOptions(Array.isArray(tags) ? tags : []);
      setCityOptions(Array.isArray(cities) ? cities : []);
      setCategoryOptions(Array.isArray(categories) ? categories : []);
    });
  }, []);

  const fetchPage = useCallback((targetPage) => {
    setLoading(true);
    return contactsApi
      .list({
        page: targetPage,
        pageSize: PAGE_SIZE,
        query: debouncedQuery,
        filters,
        includeArchived,
      })
      .then((data) => {
        const list = data?.rows ?? [];
        setRows(list);
        setTotal(data?.total ?? list.length);
        setContactsCache(list);
        setLoadError(null);
      })
      .catch((err) => {
        setRows([]);
        setTotal(0);
        setLoadError(err.message ?? 'Could not load contacts');
      })
      .finally(() => setLoading(false));
  }, [debouncedQuery, filters, includeArchived]);

  useEffect(() => {
    fetchPage(page);
  }, [page, fetchPage]);

  useEffect(() => {
    saveListState({ page, query, filters });
  }, [page, query, filters]);

  // A restored page can be past the end if contacts were removed meanwhile.
  useEffect(() => {
    if (!loading && rows.length === 0 && total > 0 && page > 1) {
      setPage(Math.max(1, Math.ceil(total / PAGE_SIZE)));
    }
  }, [loading, rows.length, total, page]);

  function updateFilters(patch) {
    setPage(1);
    setFilters((prev) => ({ ...prev, ...patch }));
  }

  function clearAll() {
    setPage(1);
    setQuery('');
    setFilters(CONTACT_PAGE_FILTER_DEFAULTS);
  }

  const selectableIds = useMemo(
    () => rows.map((r) => r.id),
    [rows],
  );

  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selectedIds.includes(id));
  const someSelected = selectableIds.some((id) => selectedIds.includes(id));

  function toggleSelect(id) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  function toggleSelectAll() {
    if (allSelected) {
      setSelectedIds((prev) => prev.filter((id) => !selectableIds.includes(id)));
    } else {
      setSelectedIds((prev) => [...new Set([...prev, ...selectableIds])]);
    }
  }

  const columns = [
    {
      key: 'full_name',
      label: 'Name',
      render: (r) => (
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium">{r.full_name}</span>
          <SystemLabelPills labels={r.system_labels} />
        </span>
      ),
    },
    { key: 'city', label: 'City' },
    {
      key: 'followers',
      label: 'Followers',
      render: (r) => (
        <span title={r.instagram_followers == null ? '' : String(r.instagram_followers)}>
          {formatFollowers(r.instagram_followers)}
        </span>
      ),
    },
    { key: 'primary_category_name', label: 'Category', render: (r) => r.primary_category_name ?? '—' },
    { key: 'classification', label: 'Class', render: (r) => formatClassification(r.classification) },
    {
      key: 'status',
      label: 'Status',
      render: (r) => (
        <div className="flex gap-1">
          <Pill tone={statusTone(r.status)}>{formatContactStatus(r.status)}</Pill>
          {r.is_blacklisted && <Pill tone="danger">Blacklisted</Pill>}
        </div>
      ),
    },
  ];

  const showEmpty = !loading && rows.length === 0;

  return (
    <div className="mx-auto max-w-6xl space-y-4 pb-24">
      <PageHeader
        title={MODULES.contactDatabase.pageTitle}
        subtitle={MODULES.contactDatabase.subtitle}
        actions={
          <>
            {canImport && (
              <Link to="/import" className="btn-secondary">Bulk Import</Link>
            )}
            <button type="button" className="btn-primary" onClick={() => setAddOpen(true)}>
              Add Contact
            </button>
          </>
        }
      />

      {loadError && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-2xs text-red-800">{loadError}</div>
      )}

      <ContactFilters
        query={query}
        onQueryChange={(value) => {
          setPage(1);
          setQuery(value);
        }}
        filters={filters}
        onChange={updateFilters}
        cityOptions={cityOptions}
        tagOptions={tagOptions}
        categoryOptions={categoryOptions}
        onClear={clearAll}
      />

      <ListPagination
        page={page}
        pageSize={PAGE_SIZE}
        total={total}
        loading={loading}
        onPageChange={setPage}
      />

      {loading && rows.length === 0 ? (
        <div className="panel px-4 py-10 text-center text-2xs text-ink-secondary">
          Loading contacts…
        </div>
      ) : showEmpty ? (
        <div className="panel px-4 py-10 text-center text-2xs text-ink-secondary">
          No contacts match these filters.
        </div>
      ) : (
        <div className={loading ? 'opacity-60 pointer-events-none' : ''}>
          <DataTable
            columns={columns}
            rows={rows}
            responsive
            selectable
            selected={selectedIds}
            onSelect={toggleSelect}
            onSelectAll={toggleSelectAll}
            allSelected={allSelected}
            someSelected={someSelected}
            onRowClick={(row) => navigate(`/contacts/${row.id}`)}
          />
        </div>
      )}

      {!showEmpty && (
        <ListPagination
          page={page}
          pageSize={PAGE_SIZE}
          total={total}
          loading={loading}
          onPageChange={setPage}
        />
      )}

      <ContactBatchActionBar
        selectedIds={selectedIds}
        onClear={() => setSelectedIds([])}
        onComplete={() => fetchPage(page)}
      />

      <AddContactDrawer
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onSaved={() => {
          if (page !== 1) setPage(1);
          else fetchPage(1);
        }}
      />
    </div>
  );
}

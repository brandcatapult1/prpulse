import { Pill } from '../../lib/format.jsx';

export function CampaignTagSummary({ tags }) {
  const list = tags ?? [];
  if (list.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {list.map((t) => (
        <Pill key={t.id ?? t.name ?? t} tone="info">{t.name ?? t}</Pill>
      ))}
    </div>
  );
}

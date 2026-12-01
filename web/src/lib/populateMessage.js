/** What to tell the user after adding creators to a campaign. */
export function populateMessage(result, campaignName) {
  const created = result?.created?.length ?? 0;
  const skipped = result?.skipped?.length ?? 0;
  const blocked = result?.blocked?.length ?? 0;
  const parts = [`${created} added to ${campaignName ?? 'campaign'}`];
  if (skipped > 0) parts.push(`${skipped} already on campaign`);
  if (blocked > 0) parts.push(`${blocked} not added (inactive, archived or blacklisted)`);
  return parts.join(' · ');
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function classifyMaintenance({ archived, pushedAt, latestStableDate, now = new Date() }) {
  if (archived === true) {
    return {
      status: "Archived",
      reason: "The upstream repository reports that it is archived.",
      evidence: ["GitHub repository archived flag"],
    };
  }

  const pushed = pushedAt ? Date.parse(pushedAt) : NaN;
  const released = latestStableDate ? Date.parse(latestStableDate) : NaN;
  if (!Number.isFinite(pushed) && !Number.isFinite(released)) {
    return { status: "Unknown", reason: "No reliable upstream activity or release-date evidence was available.", evidence: [] };
  }

  const pushAgeDays = Number.isFinite(pushed) ? (now.valueOf() - pushed) / DAY_MS : null;
  const releaseAgeDays = Number.isFinite(released) ? (now.valueOf() - released) / DAY_MS : null;
  const evidence = [];
  if (Number.isFinite(pushed)) evidence.push(`Upstream repository last pushed ${new Date(pushed).toISOString().slice(0, 10)}.`);
  if (Number.isFinite(released)) evidence.push(`Latest stable Maven Central release published ${new Date(released).toISOString().slice(0, 10)}.`);

  if (pushAgeDays !== null && releaseAgeDays !== null && pushAgeDays <= 365 && releaseAgeDays <= 730) {
    return { status: "Actively maintained", reason: "Recent upstream activity and a stable release provide positive maintenance signals.", evidence };
  }
  if (pushAgeDays !== null && releaseAgeDays !== null && pushAgeDays > 1095 && releaseAgeDays > 1460) {
    return { status: "Potentially unmaintained", reason: "Both repository activity and stable release evidence are several years old; verify with project policy before relying on this classification.", evidence };
  }
  return { status: "Maintenance uncertain", reason: "Available activity and release evidence is mixed or older than the active-maintenance window.", evidence };
}

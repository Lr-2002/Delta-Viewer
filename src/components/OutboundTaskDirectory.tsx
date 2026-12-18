import type {ReactNode} from "react";
import {Building2, CalendarDays, ChevronDown, ChevronRight, Layers} from "lucide-react";
import {t} from "../lib/i18n";
import type {OutboundBatch, OutboundCompany} from "../lib/outbound-review";

type FolderCounts = {batchCount: number; recordingCount: number | null};
type DateFolder = FolderCounts & {key: string; date: string | null; batches: OutboundBatch[]};
type CompanyFolder = FolderCounts & {key: string; name: string; dates: DateFolder[]};

export function groupOutboundTasks(batches: OutboundBatch[], companies: OutboundCompany[],
  count: (batch: OutboundBatch) => number | null = batch => batch.total): CompanyFolder[] {
  const sumCounts = (counts: (number | null)[]) => counts.includes(null) ? null :
    counts.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const names = new Map(companies.map(company => [company.id, company.name]));
  const grouped = new Map<string | null, Map<string | null, OutboundBatch[]>>();
  for (const batch of batches) {
    const company = batch.customerId ?? null;
    const date = batch.uploadDate ?? null;
    const dates = grouped.get(company) ?? new Map<string | null, OutboundBatch[]>();
    if (!grouped.has(company)) grouped.set(company, dates);
    const rows = dates.get(date);
    if (rows) rows.push(batch);
    else dates.set(date, [batch]);
  }
  return Array.from(grouped, ([company, byDate]) => {
    const dates = Array.from(byDate, ([date, rows]) => ({
      key: JSON.stringify(["date", company, date]),
      date,
      batches: rows,
      batchCount: rows.length,
      recordingCount: sumCounts(rows.map(count)),
    })).sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
    return {
      key: JSON.stringify(["company", company]),
      name: company ? names.get(company) ?? company : "",
      dates,
      batchCount: dates.reduce((count, folder) => count + folder.batchCount, 0),
      recordingCount: sumCounts(dates.map(folder => folder.recordingCount)),
    };
  });
}

export function OutboundFolderButton({label, open, onToggle, icon: Icon, counts, children}: {
  label: string; open: boolean; onToggle: () => void; icon: typeof Layers; counts?: FolderCounts; children?: ReactNode;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  const summary = counts && (counts.recordingCount === null ? t("{0} 批", [counts.batchCount]) :
    t("{0} 批 · {1} 条", [counts.batchCount, counts.recordingCount]));
  return <button type="button" className="outbound-folder-toggle" aria-label={label} aria-description={summary} aria-expanded={open} onClick={onToggle}>
    <Chevron size={16} aria-hidden="true"/>
    <Icon size={17} className="outbound-folder-icon" aria-hidden="true"/>
    <span className="outbound-folder-label">{label}</span>
    {children}
    {summary && <small>{summary}</small>}
  </button>;
}

export function OutboundTaskDirectory({folders, isOpen, onToggle, renderBatch}: {
  folders: CompanyFolder[];
  isOpen: (key: string, onlyChild: boolean) => boolean;
  onToggle: (key: string, open: boolean) => void;
  renderBatch: (batch: OutboundBatch) => ReactNode;
}) {
  return <div className="outbound-task-list" aria-label={t("外发审核目录")}>
    {folders.map(company => {
      const companyOpen = isOpen(company.key, folders.length === 1);
      return <div key={company.key} className="outbound-company-folder">
        <div className="outbound-directory-row outbound-directory-company">
          <OutboundFolderButton icon={Building2} label={company.name || t("公司未知")} open={companyOpen} onToggle={() => onToggle(company.key, !companyOpen)} counts={company}/>
        </div>
        {companyOpen && company.dates.map(folder => {
          const dateOpen = isOpen(folder.key, company.dates.length === 1);
          return <div key={folder.key} className="outbound-date-folder">
            <div className="outbound-directory-row outbound-directory-date">
              <OutboundFolderButton icon={CalendarDays} label={folder.date ?? t("上传日期未知")} open={dateOpen} onToggle={() => onToggle(folder.key, !dateOpen)} counts={folder}/>
            </div>
            {dateOpen && folder.batches.map(renderBatch)}
          </div>;
        })}
      </div>;
    })}
  </div>;
}

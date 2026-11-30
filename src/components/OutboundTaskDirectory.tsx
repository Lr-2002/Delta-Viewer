import type {ReactNode} from "react";
import {Building2, CalendarDays, ChevronDown, ChevronRight, Layers} from "lucide-react";
import {t} from "../lib/i18n";
import type {OutboundBatch, OutboundCompany} from "../lib/outbound-review";

type DateFolder = {key: string; date: string | null; batches: OutboundBatch[]};
type CompanyFolder = {key: string; name: string; dates: DateFolder[]; batchCount: number};

export function groupOutboundTasks(batches: OutboundBatch[], companies: OutboundCompany[]): CompanyFolder[] {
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
  return Array.from(grouped, ([company, dates]) => ({
    key: JSON.stringify(["company", company]),
    name: company ? names.get(company) ?? company : "",
    batchCount: Array.from(dates.values()).reduce((count, rows) => count + rows.length, 0),
    dates: Array.from(dates, ([date, rows]) => ({
      key: JSON.stringify(["date", company, date]), date, batches: rows,
    })).sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")),
  }));
}

export function OutboundFolderButton({label, open, onToggle, icon: Icon, children}: {
  label: string; open: boolean; onToggle: () => void; icon: typeof Layers; children?: ReactNode;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return <button type="button" className="outbound-folder-toggle" aria-label={label} aria-expanded={open} onClick={onToggle}>
    <Chevron size={16} aria-hidden="true"/>
    <Icon size={17} className="outbound-folder-icon" aria-hidden="true"/>
    <span className="outbound-folder-label">{label}</span>
    {children}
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
          <OutboundFolderButton icon={Building2} label={company.name || t("公司未知")} open={companyOpen} onToggle={() => onToggle(company.key, !companyOpen)}>
            <small>{t("{0} 批", [company.batchCount])}</small>
          </OutboundFolderButton>
        </div>
        {companyOpen && company.dates.map(folder => {
          const dateOpen = isOpen(folder.key, company.dates.length === 1);
          return <div key={folder.key} className="outbound-date-folder">
            <div className="outbound-directory-row outbound-directory-date">
              <OutboundFolderButton icon={CalendarDays} label={folder.date ?? t("上传日期未知")} open={dateOpen} onToggle={() => onToggle(folder.key, !dateOpen)}>
                <small>{t("{0} 批", [folder.batches.length])}</small>
              </OutboundFolderButton>
            </div>
            {dateOpen && folder.batches.map(renderBatch)}
          </div>;
        })}
      </div>;
    })}
  </div>;
}

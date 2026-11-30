import { ChartNoAxesColumn, ChevronDown } from "lucide-react";
import { localeTag, t } from "../lib/i18n";
import type { OutboundProgress } from "../lib/outbound-review";

export const emptyOutboundProgress: OutboundProgress = {total: 0, reviewed: 0, valid: 0, invalid: 0, anomalous: 0};

export function addOutboundProgress(sum: OutboundProgress, row: OutboundProgress): OutboundProgress {
  return {
    total: sum.total + row.total,
    reviewed: sum.reviewed + row.reviewed,
    valid: sum.valid + row.valid,
    invalid: sum.invalid + row.invalid,
    anomalous: sum.anomalous + row.anomalous,
  };
}

export function outboundValidRate({valid, reviewed}: OutboundProgress) {
  return reviewed ? (valid / reviewed).toLocaleString(localeTag(), {style: "percent", maximumFractionDigits: 1}) : "—";
}

export function OutboundUploadDateProgressTable({days, onSelect}: {
  days: [string | null, OutboundProgress][];
  onSelect: (date: string) => void;
}) {
  return <details className="outbound-upload-date-progress">
    <summary><ChartNoAxesColumn size={14} aria-hidden="true"/>{t("每日质量对比")}<ChevronDown size={13} aria-hidden="true"/></summary>
    {days.length > 0 ? <div className="outbound-upload-date-table" tabIndex={0} role="region" aria-label={t("每日质量对比")}>
      <table>
        <thead><tr>
          {["上传日期", "总条数", "已审", "有效", "无效", "异常", "未审核", "已审有效率"].map(label =>
            <th key={label} scope="col">{t(label)}</th>)}
        </tr></thead>
        <tbody>{days.map(([date, counts]) => <tr key={date ?? ""}>
          <th scope="row">{date ? <button type="button" onClick={() => onSelect(date)}>{date}</button> : t("上传日期未知")}</th>
          <td>{counts.total}</td><td>{counts.reviewed}</td><td>{counts.valid}</td><td>{counts.invalid}</td>
          <td>{counts.anomalous}</td><td>{counts.total - counts.reviewed}</td><td>{outboundValidRate(counts)}</td>
        </tr>)}</tbody>
      </table>
    </div> : <p>{t("没有符合日期范围的录制")}</p>}
  </details>;
}

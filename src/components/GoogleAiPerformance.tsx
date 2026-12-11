"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { readGoogleAi } from "@/lib/googleAi/report";
import styles from "./GoogleAiPerformance.module.css";

type Serialized<T> = T extends Date ? string : T extends object ? { [K in keyof T]: Serialized<T[K]> } : T;
type Report = Serialized<Awaited<ReturnType<typeof readGoogleAi>>>;
type Site = Report["websites"][number];
const fmt = Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const number = (value: number | null | undefined) => value == null ? "–" : fmt.format(value);
const pct = (value: number | null | undefined) => value == null ? "–" : number(value) + "%";
const timestamp = (value?: string | null) => value ? new Date(value).toLocaleString() : "–";
const columns = [
  ["Website", "website"], ["AI Impressions", "impressions"], ["AI Clicks", "clicks"],
  ["AI CTR", "ctr"], ["Impressions Change %", "impressionsChange"], ["Clicks Change %", "clicksChange"],
  ["Pages with AI Visibility", "pagesWithVisibility"], ["AI Impression Share", "impressionShare"],
  ["AI Click Share", "clickShare"], ["Last Sync", "lastSuccessfulSync"], ["Status", "status"],
] as const;
type Column = typeof columns[number][1];

function Chart({ title, data, metric = "impressions", category = "date", bar = false }:
    { title: string; data: Record<string, unknown>[]; metric?: string; category?: string; bar?: boolean }) {
  const axis = <><CartesianGrid vertical={false} stroke="var(--color-border)" />
    <XAxis dataKey={category} minTickGap={16} tickFormatter={value => category === "date" ? String(value).slice(5) : value} />
    <YAxis width={42} tickFormatter={number} /><Tooltip contentStyle={{ background: "var(--color-card)", borderColor: "var(--color-border)" }} /></>;
  return <section className={styles.card}><h2>{title}</h2>
    {data.some(point => point[metric] != null) ? <div className={styles.chart}><ResponsiveContainer>
      {bar ? <BarChart data={data}>{axis}<Bar dataKey={metric} fill="var(--color-accent-blue)" /></BarChart> :
        <LineChart data={data}>{axis}<Line dataKey={metric} stroke="var(--color-accent-blue)" dot={false} /></LineChart>}
    </ResponsiveContainer></div> : <p className={styles.muted}>No AI Data Returned</p>}
  </section>;
}

function display(site: Partial<Site>, key: Column) {
  const value = site[key];
  if (key === "lastSuccessfulSync") return timestamp(value as string | null);
  if (key === "status" || key === "website") return String(value ?? "");
  return ["ctr", "impressionsChange", "clicksChange", "impressionShare", "clickShare"].includes(key)
    ? pct(value as number | null) : number(value as number | null);
}

function download(rows: Partial<Site>[]) {
  const cell = (value: string) => '"' + (/^[=+@\t\r]/.test(value) || /^-[^\d]/.test(value) ? "'" : "") + value.replaceAll('"', '""') + '"';
  const lines = [columns.map(([label]) => cell(label)).join(","), ...rows.map(row => columns.map(([, key]) => {
    const raw = row[key];
    return cell(raw == null ? "" : String(raw));
  }).join(","))];
  const url = URL.createObjectURL(new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "google-ai-performance.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function GoogleAiPerformance({ siteId }: { siteId?: string }) {
  const params = useSearchParams();
  const [site, setSite] = useState(siteId ?? params.get("site") ?? "");
  const [searchType, setSearchType] = useState(params.get("searchType") ?? "web");
  const [period, setPeriod] = useState(params.get("days") ?? "28");
  const [start, setStart] = useState(params.get("startDate") ?? "");
  const [end, setEnd] = useState(params.get("endDate") ?? "");
  const [data, setData] = useState<Report>();
  const [properties, setProperties] = useState<{ website: string; property: string }[]>([]);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<{ key: Column; asc: boolean }>({ key: "impressions", asc: false });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [minImpressions, setMinImpressions] = useState(100);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (siteId) return;
    const controller = new AbortController();
    fetch("/api/google-ai?days=1&limit=1", { signal: controller.signal }).then(async response => {
      if (response.ok) {
        const report: Report = await response.json();
        setProperties([...report.websites, ...report.platforms, ...report.missing]);
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [siteId, refresh]);

  useEffect(() => {
    if (period === "custom" && (!start || !end)) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ site, searchType, limit: "100", days: period === "custom" ? "28" : period });
    if (period === "custom") { query.set("startDate", start); query.set("endDate", end); }
    setError("");
    fetch("/api/google-ai?" + query, { signal: controller.signal }).then(async response => {
      const report = await response.json();
      if (!response.ok) throw new Error(report.error ?? "Unable to load report");
      setData(report);
      setMinImpressions(report.minImpressions);
    }).catch(error => {
      if (error.name !== "AbortError") { setData(undefined); setError(error.message); }
    });
    return () => controller.abort();
  }, [site, searchType, period, start, end, refresh]);

  useEffect(() => {
    const interval = setInterval(() => setRefresh(value => value + 1), 60_000);
    return () => clearInterval(interval);
  }, []);

  async function action(method: "POST" | "PATCH") {
    setBusy(true);
    try {
      const response = await fetch("/api/google-ai", method === "POST" ? { method } : {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ minImpressions }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Request failed");
      setNotice(method === "PATCH" ? "Alert settings saved" : result.busy ? "Sync already running" : "Sync queued");
      setRefresh(value => value + 1);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Request failed"); }
    finally { setBusy(false); }
  }

  const websites: Partial<Site>[] = [...(data?.websites ?? []), ...(data?.missing ?? [])];
  const platformSites = data?.platforms ?? [];
  const matching = (rows: Partial<Site>[]) => rows.filter(row => (row.website ?? "").toLowerCase().includes(filter.toLowerCase()) ||
    (row.status ?? "").toLowerCase().includes(filter.toLowerCase())).sort((a, b) => {
    const left = a[sort.key];
    const right = b[sort.key];
    if (left == null) return right == null ? 0 : 1;
    if (right == null) return -1;
    const result = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
    return sort.asc ? result : -result;
  });
  const shown = matching(websites);
  const platformRows = matching(platformSites);
  const detail = site && [...(data?.websites ?? []), ...platformSites][0];

  function siteTable(rows: Partial<Site>[]) {
    return <div className={styles.table}><table>
      <thead><tr>{columns.map(([label, key]) => <th key={key} scope="col" aria-sort={sort.key === key ? sort.asc ? "ascending" : "descending" : undefined}>
        <button onClick={() => setSort({ key, asc: sort.key === key ? !sort.asc : true })}>{label}</button>
      </th>)}</tr></thead>
      <tbody>{rows.map(row => <tr key={row.property}>{columns.map(([, key]) => <td key={key} title={key === "website" ? row.property : undefined}>
        {key === "website" && row.property && !site ? <Link href={{
          pathname: "/google-ai", query: { site: row.property, searchType, ...(period === "custom" ? { days: period, startDate: start, endDate: end } : { days: period }) },
        }} onClick={() => setSite(row.property ?? "")}>{row.handle ?? row.website}</Link> : display(row, key)}
        {key === "status" && row.coveredDays !== undefined && !row.complete ? ` (${row.coveredDays} days synced)` : ""}
      </td>)}</tr>)}</tbody>
    </table></div>;
  }

  return <section className={styles.report}>
    <header className={styles.heading}><h1>{siteId ? "Google AI" : "Google AI Performance"}</h1>
      <button disabled={busy} onClick={() => void action("POST")}>Sync Now</button></header>
    <div className={styles.controls}>
      {!siteId && <label>Website<select value={site} onChange={event => setSite(event.target.value)}>
        <option value="">All Websites</option>
        {site && !properties.some(row => row.property === site) && <option value={site}>{site}</option>}
        {properties.map(row => <option key={row.property} value={row.property}>{row.website}</option>)}
      </select></label>}
      <label>Search Type<select value={searchType} onChange={event => setSearchType(event.target.value)}>
        <option value="web">Web</option><option value="webMultimodal">Web Multimodal</option><option value="discover">Discover</option>
      </select></label>
      <label>Period<select value={period} onChange={event => setPeriod(event.target.value)}>
        {[7, 28, 90, 180].map(days => <option key={days} value={days}>Last {days} Days</option>)}
        <option value="all">All Time</option><option value="custom">Custom Date Range</option>
      </select></label>
      {period === "custom" && <>
        <label>Start Date<input type="date" value={start} onChange={event => setStart(event.target.value)} /></label>
        <label>End Date<input type="date" value={end} onChange={event => setEnd(event.target.value)} /></label>
      </>}
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {!data && !error && <p role="status">Loading Google AI Performance…</p>}
    {data && <>
      <p className={styles.muted}>{data.startDate} to {data.endDate} vs {data.previousStart} to {data.previousEnd} · Pacific dates · Latest data {data.dataDate ?? "unavailable"} · Daily sync {data.autoSync ? "08:00 Israel time" : "disabled"}</p>
      <dl className={styles.kpis}>{([
        ["Total AI Impressions", number(data.totals.impressions)], ["Total AI Clicks", number(data.totals.clicks)],
        ["AI CTR", pct(data.totals.ctr)], ["Pages with AI Visibility", number(data.totals.pagesWithVisibility)],
        ["AI Impression Share", pct(data.totals.impressionShare)], ["AI Click Share", pct(data.totals.clickShare)],
        ["Last Successful Sync", timestamp(data.totals.lastSuccessfulSync)],
      ] as const).map(([label, value]) => <div className={styles.card} key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      <p className={styles.muted}>{data.coverage} Comparable sites in this period: {data.totals.comparableSites}.</p>
      <div className={styles.grid}>
        <Chart title="AI Impressions Over Time" data={data.series} />
        <Chart title="AI Clicks Over Time" data={data.series} metric="clicks" />
        <Chart title="AI CTR Over Time" data={data.series} metric="ctr" />
        <Chart title="AI Share of Google Search" data={data.series} metric="impressionShare" />
        <Chart title="AI Performance by Website" data={data.websites} category="website" bar />
        <Chart title="AI Performance by Country" data={data.countries.slice(0, 8)} category="key" bar />
        {data.devices ? <Chart title="AI Performance by Device" data={data.devices} category="key" bar /> :
          <section className={styles.card}><h2>AI Performance by Device</h2><p className={styles.muted}>Device breakdown is unavailable for Discover.</p></section>}
      </div>
      <section className={styles.card}>
        <div className={styles.heading}><h2>Website Performance</h2>
          <div className={styles.controls}><input aria-label="Filter websites and statuses" placeholder="Filter websites or status" value={filter} onChange={event => setFilter(event.target.value)} />
            <button onClick={() => download([...shown, ...platformRows])}>Export CSV</button></div></div>
        {shown.length ? siteTable(shown) : <p className={styles.muted}>No website rows</p>}
      </section>
      {platformRows.length > 0 && <section className={styles.card}><h2>Platform Properties</h2>{siteTable(platformRows)}</section>}
      {detail && <section className={styles.card}><h2>Pages</h2>
        {detail.pages.length ? <div className={styles.table}><table>
          <thead><tr>{["Page URL", "AI Impressions", "AI Clicks", "AI CTR", "Previous Period Impressions", "Change %", "Total Search Impressions", "Total Search Clicks", "AI Share"].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{detail.pages.map(row => <tr key={row.key}>
            <td title={row.key}>{/^https?:\/\//i.test(row.key) ? <a href={row.key} target="_blank" rel="noreferrer">{row.key}</a> : row.key}</td>
            <td>{row.impressions === null ? "No AI Data Returned" : number(row.impressions)}</td>
            <td>{number(row.clicks)}</td><td>{pct(row.ctr)}</td><td>{number(row.previousImpressions)}</td>
            <td>{pct(row.change)}</td><td>{number(row.overallImpressions)}</td><td>{number(row.overallClicks)}</td>
            <td>{pct(row.impressionShare)}</td>
          </tr>)}</tbody>
        </table></div> : <p className={styles.muted}>No AI Data Returned</p>}
      </section>}
      <section className={styles.card}><h2>AI Growth Opportunities</h2>
        {[...data.websites, ...platformSites].flatMap(row => row.opportunities).length ? <ul>
          {[...data.websites, ...platformSites].flatMap(site => site.opportunities.map(row => ({ ...row, website: site.website }))).slice(0, 30).map(row =>
            <li key={row.website + row.kind + row.subject}><strong>{row.kind}</strong> · {row.website} · {row.subject}. {row.suggestion}</li>)}
        </ul> : <p className={styles.muted}>No opportunities found for this period.</p>}
      </section>
      <section className={styles.card}><h2>Alerts</h2>
        <div className={styles.controls}><label>Minimum impressions<input type="number" min={1} max={1_000_000} value={minImpressions}
          onChange={event => setMinImpressions(Number(event.target.value))} /></label>
          <button disabled={busy} onClick={() => void action("PATCH")}>Save Alert Threshold</button></div>
        {data.alerts.length ? <ul>{data.alerts.map(alert => <li key={alert.id}>
          {alert.date} · {alert.website} · {alert.kind}{alert.subject ? " · " + alert.subject : ""}
        </li>)}</ul> : <p className={styles.muted}>No Google AI alerts.</p>}
      </section>
    </>}
  </section>;
}

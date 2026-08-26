/**
 * CGM 传感器异常值检测 — 独立模块（v4.3 生产校准版）
 * ======================================================
 * 零外部依赖，可直接复制到任何 TypeScript/JavaScript 项目使用。
 *
 * v4.3 变更（2026-08-24，v4.1 生产规则移植）：
 *   - 移植 v4.1 的 9 类异常特征层（在 49.2 万真实传感器 + 真值测试 Kappa 0.875 上校准）：
 *     佩戴超期 / 信号中断 / 压塞伪低血糖 / 读数冻结 / 极端值 / 残片 / 尖峰毛刺 / 低值漂移 / 采样间隔
 *   - v4.1 特征层驱动 qualityLevel（主判定），TS 原有 L0/L2/L3/L4 + SUSP 范围为信息性层
 *   - 修复 v4.2 的漏报问题（v4.2 仅剩"生理不可能+末尾恒定"可行动，漏掉 90.95% 异常）
 *
 * v4.2 修正（基于 v4.1 交叉验证 + 代码审查）：
 *   A. 真实低/高血糖不再误判为传感器故障（SUSP 范围 → 信息性）
 *   B. 恒定值（脱落）检测按采样间隔缩放（窗口 = max(60, 采样间隔×8) 分钟）
 *   C. CONGA 间隔按采样间隔缩放（60min/采样间隔）
 *   D. 短佩戴时 dataCompleteness 返回 undefined
 *
 * 校准依据：
 *   - 493,550 真实传感器（Libre 15min / 微泰 1min / Dexcom 5min）交叉验证
 *   - 与 v4.1 生产规则（真值验证 Kappa 0.875）对齐
 *   - 移除了对血糖非平稳/右偏/多峰信号不适用的统计方法
 *
 * 使用示例：
 *   import { detectCgmAnomalies } from './cgm-anomaly-detection-fixed';
 *
 *   const report = detectCgmAnomalies(readings, {
 *     sampleIntervalMinutes: 15,  // Libre 3
 *     sensorMaxDays: 15,          // Libre 实际可用天数
 *   });
 */

// ============================================================
// 类型定义
// ============================================================

export interface CgmGlucoseReading {
  glucose_mgdl: number;
  timestamp?: string;
}

export interface CgmDetectionOptions {
  /** 主导采样间隔（分钟），默认 5。Libre=15, 微泰=1 */
  sampleIntervalMinutes?: number;
  /** 传感器最大有效期（天），默认 14。Libre=15, Dexcom=10 */
  sensorMaxDays?: number;
  /** 参考时间（用于陈旧数据检测），不传则跳过 */
  referenceTime?: Date;
}

export type CgmQualityLevel = 'valid' | 'suspicious' | 'rejected';

export type CgmFaultType =
  | 'data_gap' | 'sensor_expired' | 'insufficient_data'
  | 'sensor_insertion' | 'sensor_end_of_life'
  | 'physiological_low' | 'physiological_high' | 'constant_signal'
  | 'rate_of_change_aberrant' | 'pressure_artifact' | 'trend_inconsistency'
  | 'cusum_shift' | 'ewma_out_of_control' | 'iqr_outlier'
  | 'modified_zscore_outlier' | 'sensor_drift' | 'stale_data'
  | 'statistical_outlier';

export interface CgmQualityEvent {
  faultType: CgmFaultType;
  level: CgmQualityLevel;
  /** 是否影响安全判定（v4.1 9 类 + 生理不可能值） */
  actionable: boolean;
  value?: number;
  threshold?: string;
  detail: string;
}

export interface AgataRiskMetrics {
  lbgi: number; hbgi: number; adrr: number; conga: number;
  cvPercent: number; meanGlucose: number; stdGlucose: number;
  meanGlucoseMgdl: number; stdGlucoseMgdl: number;
}

export interface CgmAnomalyReport {
  qualityLevel: CgmQualityLevel;
  sensorLikelyFaulty: boolean;
  events: CgmQualityEvent[];
  actionableEvents: CgmQualityEvent[];
  informationalEvents: CgmQualityEvent[];
  agataMetrics?: AgataRiskMetrics;
  /** 数据完整率（0-1）；短佩戴时 undefined */
  dataCompleteness?: number;
  summary: string;
}

// ============================================================
// 默认配置
// ============================================================

const DEFAULT_SAMPLE_INTERVAL_MIN = 5;
const DEFAULT_SENSOR_MAX_DAYS = 14;

// 短佩戴豁免：< 3 天或 < 24 点不判数据不足
const MIN_WEAR_DAYS_FOR_COMPLETENESS = 3;
const MIN_POINTS_FOR_COMPLETENESS = 24;

// ---- v4.1 特征层阈值（49.2 万真实数据校准 + 真值测试修正）----
const V41_WEAR_MAX_LIBRE = 15.5;      // 佩戴超期（天）
const V41_WEAR_MAX_OTHER = 21.0;
const V41_GAP4H_MIN = 2;              // 信号中断：>4h 缺口 ≥2
const V41_GAP2H_MIN = 5;              // 或 >2h 缺口 ≥5
const V41_PCT_LT25 = 4.0;             // 压塞：<2.5 mmol/L 占比 >4%
const V41_PCT_LT25_SEVERE = 5.0;      // 压塞升级：>5%
const V41_MIN_WEAR_COMPRESSION = 3.0; // 压塞最短佩戴
const V41_FLAT_HOURS = 6;             // 冻结：连续 6h 完全相同（按采样间隔缩放点数）
const V41_PCT_GT25 = 0.5;             // 极端值：>25 mmol/L 占比 >0.5%
const V41_PCT_LT15 = 0.5;             // 或 <1.5 mmol/L 占比 >0.5%
const V41_INCOMPLETE_DAYS = 3;        // 残片：不完整天数 ≥3
const V41_INCOMPLETE_RATIO = 0.20;    // 或占比 >20%
const V41_INCOMPLETE_RATIO_SEVERE = 0.50;  // 升级：>50%
const V41_INCOMPLETE_DAILY_RATIO = 0.40;   // 每日点数 < 满额 40% 算不完整
const V41_MIN_WEAR_FRAGMENT = 3.0;    // 残片最短佩戴
const V41_MIN_WEAR_FRAGMENT_DOWNGRADE = 5.0;  // 残片 3-5 天单触发降级可疑
const V41_SPIKE_DELTA = 3.0;          // 尖峰毛刺：|Δ| > 3 mmol/L
const V41_SPIKE_MIN_N = 8;            // 且数量 ≥8
const V41_SPIKE_DENSITY = 0.008;      // 密度 ≥0.8%
const V41_SPIKE_DENSITY_HIGH = 0.03;  // 或密度 ≥3%
const V41_DRIFT_MEAN = 5.0;           // 低值漂移：均值 <5.0
const V41_DRIFT_SD = 1.0;             // 且 sd <1.0
const V41_MAX_GAP_SEVERE = 24.0;      // 升级：最大缺口 >24h
const V41_STD_INTERVALS = [1, 3, 5, 15];

// ---- L0（信息性，按采样间隔缩放）----
const DATA_GAP_MULTIPLIER = 6;
const COMPLETENESS_THRESHOLD = 0.70;
const INSERTION_TRAUMA_HOURS = 12;
const INSERTION_CV_THRESHOLD = 0.25;
const END_OF_LIFE_HOURS = 24;
const END_OF_LIFE_NOISE_RATIO = 1.3;

// ---- L1 生理常数 ----
const PHYSIO_MIN = 1.0;   // 低于此 = 生理不可能（rejected）
const PHYSIO_MAX = 30.0;  // 高于此 = 生理不可能（rejected）
const SUSP_MIN = 2.2;     // 低于此 = 可疑低值（信息性）
const SUSP_MAX = 25.0;    // 高于此 = 可疑高值（信息性）
const CONSTANT_WINDOW_MULTIPLIER = 8;
const CONSTANT_MIN_WINDOW_MIN = 60;

// ---- L2（信息性，按采样间隔缩放）----
const ABERRANT_RATE = 0.22;
const FLUCTUATION_WINDOW_POINTS = 2;
const FLUCTUATION_THRESHOLD = 1.5;
const PRESSURE_WINDOW_MIN = 10;
const PRESSURE_DROP = 3.0;
const PRESSURE_REBOUND = 5.0;
const MAX_REVERSALS_PER_HOUR = 3;

// ---- L3（信息性）----
const TIR_LOW = 3.9;
const TIR_HIGH = 10.0;
const IMPOSSIBLE_TIR_HOURS = 24;
const DRIFT_SIGMA = 4.0;
const DRIFT_CONSECUTIVE_MIN = 8;
const STALE_HOURS = 2;
const CUSUM_K = 0.5;
const CUSUM_H = 5.0;
const EWMA_LAMBDA = 0.2;
const EWMA_L = 3.0;
const IQR_MULTIPLIER = 2.5;
const MOD_Z_THRESHOLD = 5.5;

// ---- L4（信息性）----
const LBGI_HIGH = 5.0;
const HBGI_HIGH = 10.0;
const ADRR_HIGH = 50.0;
const CV_IMPLAUSIBLE = 50.0;
const SMOOTHING_DEV_THRESHOLD = 2.0;
const CONGA_WINDOW_MIN = 60;

// ============================================================
// 工具函数
// ============================================================

const MGDL_TO_MMOL = 1 / 18.018;
const MMOL_TO_MGDL = 18.018;

function mean(arr: number[]): number {
  return arr.reduce((s, v) => s + v, 0) / arr.length;
}

function stdDev(arr: number[], avg?: number): number {
  const m = avg ?? mean(arr);
  if (arr.length < 2) return 0;
  return Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / (arr.length - 1));
}

function minutesBetween(iso1: string, iso2: string): number {
  return Math.abs(Date.parse(iso1) - Date.parse(iso2)) / 60000;
}

function parseTimestamp(ts: string | undefined): number | null {
  if (!ts) return null;
  const d = Date.parse(ts);
  return Number.isFinite(d) ? d : null;
}

function makeEvent(
  faultType: CgmFaultType, level: CgmQualityLevel, actionable: boolean,
  value: number, threshold: string, detail: string,
): CgmQualityEvent {
  return { faultType, level, actionable, value, threshold, detail };
}

// ============================================================
// v4.1 特征层（主判定 — 49.2 万数据校准，Kappa 0.875）
// ============================================================

interface V41Features {
  wearDays: number;
  totalDays: number;
  nGap4h: number;
  nGap2h: number;
  maxGapHours: number;
  pctLt25: number;   // <2.5 mmol/L 占比(%)
  pctLt15: number;   // <1.5 占比(%)
  pctGt25: number;   // >25 占比(%)
  flatRuns: number;  // 连续 6h 完全相同段数
  incompleteDays: number;  // 每日点数 < 满额 40% 的天数
  nSpikes: number;   // |Δ|>3 mmol/L 跳变数
  nPoints: number;
  meanGlucose: number;
  sdGlucose: number;
  domInterval: number;  // 主导采样间隔（分钟）
}

function computeV41Features(
  vals_mgdl: number[],
  timestamps: (string | undefined)[],
  sampleIntervalMin: number,
): V41Features {
  const n = vals_mgdl.length;
  const vals_mmol = vals_mgdl.map(v => v * MGDL_TO_MMOL);

  // 有效时间戳对（升序）
  const pairs: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const p = parseTimestamp(timestamps[i]);
    if (p !== null) pairs.push([p, vals_mmol[i]]);
  }
  pairs.sort((a, b) => a[0] - b[0]);

  // 佩戴天数
  const spanMin = pairs.length >= 2 ? (pairs[pairs.length - 1][0] - pairs[0][0]) / 60000 : 0;
  const wearDays = spanMin / 1440;

  // 缺口
  let nGap4h = 0, nGap2h = 0, maxGapH = 0;
  for (let i = 1; i < pairs.length; i++) {
    const gapH = (pairs[i][0] - pairs[i - 1][0]) / 3600000;
    if (gapH > 4) nGap4h++;
    if (gapH > 2) nGap2h++;
    if (gapH > maxGapH) maxGapH = gapH;
  }

  // 占比
  const pctLt25 = vals_mmol.filter(v => v < 2.5).length / n * 100;
  const pctLt15 = vals_mmol.filter(v => v < 1.5).length / n * 100;
  const pctGt25 = vals_mmol.filter(v => v > 25).length / n * 100;

  // 冻结：连续完全相同段（容差 0.001 mmol），长度 ≥ 6h 点数
  const flatLen = Math.ceil(V41_FLAT_HOURS * 60 / sampleIntervalMin);  // 15min→24, 1min→360, 5min→72
  let flatRuns = 0, run = 1;
  for (let i = 1; i < vals_mmol.length; i++) {
    if (Math.abs(vals_mmol[i] - vals_mmol[i - 1]) < 0.001) run++;
    else {
      if (run >= flatLen) flatRuns++;
      run = 1;
    }
  }
  if (run >= flatLen) flatRuns++;

  // 残片：每日点数 < 满额 40%
  const fullDaily = 24 * 60 / sampleIntervalMin;  // 15→96, 1→1440, 5→288
  const dailyThresh = fullDaily * V41_INCOMPLETE_DAILY_RATIO;
  const dayCount = new Map<string, number>();
  for (const ts of timestamps) {
    if (!ts) continue;
    const d = new Date(parseTimestamp(ts)!);
    const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    dayCount.set(key, (dayCount.get(key) ?? 0) + 1);
  }
  let incompleteDays = 0;
  for (const c of dayCount.values()) {
    if (c < dailyThresh) incompleteDays++;
  }
  const totalDays = dayCount.size;

  // 尖峰毛刺：|Δ| > 3 mmol/L
  let nSpikes = 0;
  for (let i = 1; i < vals_mmol.length; i++) {
    if (Math.abs(vals_mmol[i] - vals_mmol[i - 1]) > V41_SPIKE_DELTA) nSpikes++;
  }

  // 均值/sd
  const avg = mean(vals_mmol);
  const sd = stdDev(vals_mmol, avg);

  // 主导采样间隔（round 后众数）
  let domInterval = sampleIntervalMin;
  if (pairs.length > 1) {
    const cnt = new Map<number, number>();
    for (let i = 1; i < pairs.length; i++) {
      const g = Math.round((pairs[i][0] - pairs[i - 1][0]) / 60000);
      if (g > 0) cnt.set(g, (cnt.get(g) ?? 0) + 1);
    }
    let best = domInterval, bestC = 0;
    for (const [g, c] of cnt) {
      if (c > bestC) { best = g; bestC = c; }
    }
    domInterval = best;
  }

  return {
    wearDays, totalDays, nGap4h, nGap2h, maxGapHours: maxGapH,
    pctLt25, pctLt15, pctGt25, flatRuns, incompleteDays,
    nSpikes, nPoints: n, meanGlucose: avg, sdGlucose: sd, domInterval,
  };
}

/**
 * v4.1 判定：9 类异常特征 → 事件 + 整体等级。
 * 规则（与 sensor_anomaly_scan_v2.py v4.1 完全一致）：
 *   - 0 触发 = valid；1 个"轻"触发 = suspicious；
 *   - 1 个"重"触发（压塞/残片/尖峰/低值漂移）= rejected；
 *   - 多触发 = rejected；冻结单触发 = rejected（v4.1 修正）；
 *   - 残片 3-5 天单触发降级 suspicious；
 *   - 升级：<2.5>5%(wear≥3) / 最大缺口>24h / 残片占比>50% → rejected
 */
function checkV41(f: V41Features): { events: CgmQualityEvent[]; level: CgmQualityLevel } {
  const events: CgmQualityEvent[] = [];
  const brand = f.domInterval === 15 ? 'Libre' : (f.domInterval === 1 ? 'Weitai' : 'Other');

  // 1. 佩戴超期
  if (f.wearDays > (brand === 'Libre' ? V41_WEAR_MAX_LIBRE : V41_WEAR_MAX_OTHER)) {
    events.push(makeEvent('sensor_expired', 'suspicious', true, Math.round(f.wearDays),
      `wear > ${brand === 'Libre' ? V41_WEAR_MAX_LIBRE : V41_WEAR_MAX_OTHER} d`,
      `Over-wear: ${f.wearDays.toFixed(1)} days`));
  }
  // 2. 信号中断
  if (f.nGap4h >= V41_GAP4H_MIN || f.nGap2h >= V41_GAP2H_MIN) {
    events.push(makeEvent('data_gap', 'suspicious', true, f.nGap4h,
      `>=${V41_GAP4H_MIN} gaps >4h or >=${V41_GAP2H_MIN} gaps >2h`,
      `Signal gaps: ${f.nGap4h}x>4h, ${f.nGap2h}x>2h, max ${f.maxGapHours.toFixed(1)}h`));
  }
  // 3. 压塞伪低血糖
  if (f.pctLt25 > V41_PCT_LT25 && f.wearDays >= V41_MIN_WEAR_COMPRESSION) {
    events.push(makeEvent('pressure_artifact', 'suspicious', true, Math.round(f.pctLt25 * 10) / 10,
      `pct<2.5 > ${V41_PCT_LT25}% (wear>=${V41_MIN_WEAR_COMPRESSION}d)`,
      `Compression artifact: ${f.pctLt25.toFixed(1)}% <2.5 mmol/L`));
  }
  // 4. 读数冻结（硬件故障强信号）
  if (f.flatRuns >= 1) {
    events.push(makeEvent('constant_signal', 'suspicious', true, f.flatRuns,
      `>=1 flat run >=${V41_FLAT_HOURS}h`,
      `Flat signal: ${f.flatRuns} run(s) >=${V41_FLAT_HOURS}h constant`));
  }
  // 5. 极端值
  if (f.pctGt25 > V41_PCT_GT25 || f.pctLt15 > V41_PCT_LT15) {
    events.push(makeEvent('physiological_high', 'suspicious', true,
      Math.max(Math.round(f.pctGt25 * 100) / 100, Math.round(f.pctLt15 * 100) / 100),
      `>25:${f.pctGt25.toFixed(2)}% or <1.5:${f.pctLt15.toFixed(2)}%`,
      `Extreme values: >25 ${f.pctGt25.toFixed(2)}%, <1.5 ${f.pctLt15.toFixed(2)}%`));
  }
  // 6. 残片
  if ((f.incompleteDays >= V41_INCOMPLETE_DAYS ||
       (f.totalDays > 0 && f.incompleteDays / f.totalDays > V41_INCOMPLETE_RATIO)) &&
      f.wearDays >= V41_MIN_WEAR_FRAGMENT) {
    events.push(makeEvent('insufficient_data', 'suspicious', true, f.incompleteDays,
      `>=${V41_INCOMPLETE_DAYS} incomplete days or >${V41_INCOMPLETE_RATIO * 100}% (wear>=${V41_MIN_WEAR_FRAGMENT}d)`,
      `Fragmented data: ${f.incompleteDays}/${f.totalDays} days <${V41_INCOMPLETE_DAILY_RATIO * 100}% points`));
  }
  // 7. 尖峰毛刺
  if (f.nPoints > 0) {
    const density = f.nSpikes / f.nPoints;
    if ((f.nSpikes >= V41_SPIKE_MIN_N && density >= V41_SPIKE_DENSITY) || density >= V41_SPIKE_DENSITY_HIGH) {
      events.push(makeEvent('rate_of_change_aberrant', 'suspicious', true, f.nSpikes,
        `>=${V41_SPIKE_MIN_N} spikes & density>=${V41_SPIKE_DENSITY * 100}% or density>=${V41_SPIKE_DENSITY_HIGH * 100}%`,
        `Spike bursts: ${f.nSpikes} jumps >${V41_SPIKE_DELTA} mmol/L (${(density * 100).toFixed(1)}%)`));
    }
  }
  // 8. 低值漂移
  if (f.meanGlucose < V41_DRIFT_MEAN && f.sdGlucose < V41_DRIFT_SD) {
    events.push(makeEvent('physiological_low', 'suspicious', true, Math.round(f.meanGlucose * 10) / 10,
      `mean<${V41_DRIFT_MEAN} & sd<${V41_DRIFT_SD}`,
      `Low drift: mean ${f.meanGlucose.toFixed(1)} sd ${f.sdGlucose.toFixed(1)}`));
  }
  // 9. 采样间隔
  if (!V41_STD_INTERVALS.includes(f.domInterval)) {
    events.push(makeEvent('statistical_outlier', 'suspicious', true, f.domInterval,
      `dom interval not in {${V41_STD_INTERVALS.join(',')}}`,
      `Non-standard interval: ${f.domInterval} min`));
  }

  // ---- v4.1 等级判定 ----
  const n = events.length;
  let level: CgmQualityLevel = 'valid';
  if (n === 0) {
    level = 'valid';
  } else if (n === 1) {
    const t = events[0].faultType;
    // 重触发：压塞/残片/尖峰/低值漂移 → 异常
    const heavy = t === 'pressure_artifact' || t === 'insufficient_data'
      || t === 'rate_of_change_aberrant' || t === 'physiological_low';
    level = heavy ? 'rejected' : 'suspicious';
    // 残片 3-5 天单触发降级
    if (t === 'insufficient_data' && f.wearDays < V41_MIN_WEAR_FRAGMENT_DOWNGRADE) level = 'suspicious';
    // 冻结单触发升级（v4.1 修正：硬件故障强信号）
    if (t === 'constant_signal') level = 'rejected';
  } else {
    level = 'rejected';
  }
  // 严重度升级
  if ((f.pctLt25 > V41_PCT_LT25_SEVERE && f.wearDays >= V41_MIN_WEAR_COMPRESSION)
      || f.maxGapHours > V41_MAX_GAP_SEVERE
      || (f.totalDays > 0 && f.incompleteDays / f.totalDays > V41_INCOMPLETE_RATIO_SEVERE)) {
    level = 'rejected';
  }

  return { events, level };
}

// ============================================================
// L0: 数据完整性（信息性事件，采样间隔感知）
// ============================================================

function checkDataGaps(
  readings: CgmGlucoseReading[],
  gapThresholdMin: number,
): CgmQualityEvent[] {
  const events: CgmQualityEvent[] = [];
  const sorted = [...readings].filter(r => r.timestamp).sort(
    (a, b) => parseTimestamp(a.timestamp!)! - parseTimestamp(b.timestamp!)!,
  );
  for (let i = 1; i < sorted.length; i++) {
    const gap = minutesBetween(sorted[i - 1].timestamp!, sorted[i].timestamp!);
    if (gap > gapThresholdMin) {
      events.push(makeEvent('data_gap', 'suspicious', false, Math.round(gap),
        '> ' + gapThresholdMin + ' min', 'Data gap: ' + Math.round(gap) + ' min'));
    }
  }
  return events;
}

function checkSensorExpiry(
  readings: CgmGlucoseReading[],
  maxDays: number,
): CgmQualityEvent | null {
  const withTs = readings.filter(r => r.timestamp);
  if (withTs.length < 2) return null;
  const sorted = withTs.sort((a, b) => parseTimestamp(a.timestamp!)! - parseTimestamp(b.timestamp!)!);
  const ageDays = minutesBetween(sorted[0].timestamp!, sorted[sorted.length - 1].timestamp!) / 1440;
  if (ageDays > maxDays) {
    return makeEvent('sensor_expired', 'suspicious', false, Math.round(ageDays),
      '> ' + maxDays + ' days', 'Sensor age: ' + Math.round(ageDays) + ' days');
  }
  return null;
}

function checkDataCompleteness(
  readings: CgmGlucoseReading[],
  sampleIntervalMin: number,
): { completeness?: number; event: CgmQualityEvent | null } {
  const withTs = readings.filter(r => r.timestamp);
  if (withTs.length < 2) return { completeness: undefined, event: null };

  // 短佩戴豁免（D: 返回 undefined，不误报 100% 完整）
  const sorted = withTs.sort((a, b) => parseTimestamp(a.timestamp!)! - parseTimestamp(b.timestamp!)!);
  const totalDays = minutesBetween(sorted[0].timestamp!, sorted[sorted.length - 1].timestamp!) / 1440;
  if (totalDays < MIN_WEAR_DAYS_FOR_COMPLETENESS || readings.length < MIN_POINTS_FOR_COMPLETENESS) {
    return { completeness: undefined, event: null };
  }

  const totalMin = minutesBetween(sorted[0].timestamp!, sorted[sorted.length - 1].timestamp!);
  if (totalMin <= 0) return { completeness: 1, event: null };
  const expected = Math.floor(totalMin / sampleIntervalMin) + 1;
  const completeness = Math.min(readings.length / expected, 1);
  let event: CgmQualityEvent | null = null;
  if (completeness < COMPLETENESS_THRESHOLD) {
    event = makeEvent('insufficient_data', 'suspicious', false, Math.round(completeness * 100),
      '< ' + (COMPLETENESS_THRESHOLD * 100) + '%',
      'Completeness: ' + Math.round(completeness * 100) + '% (' + readings.length + '/' + expected + ' pts)');
  }
  return { completeness, event };
}

function checkInsertionTrauma(readings: CgmGlucoseReading[]): CgmQualityEvent | null {
  const withTs = readings.filter(r => r.timestamp);
  if (withTs.length < 4) return null;
  const sorted = withTs.sort((a, b) => parseTimestamp(a.timestamp!)! - parseTimestamp(b.timestamp!)!);
  const firstTime = parseTimestamp(sorted[0].timestamp!)!;
  const cutoff = firstTime + INSERTION_TRAUMA_HOURS * 3600000;
  const insertionObs = sorted.filter(r => parseTimestamp(r.timestamp!)! <= cutoff);
  if (insertionObs.length < 4) return null;
  const vals = insertionObs.map(r => r.glucose_mgdl * MGDL_TO_MMOL);
  const avg = mean(vals);
  const sd = stdDev(vals, avg);
  if (avg > 0 && sd / avg > INSERTION_CV_THRESHOLD) {
    return makeEvent('sensor_insertion', 'suspicious', false, Math.round(sd / avg * 100),
      'CV > ' + (INSERTION_CV_THRESHOLD * 100) + '%',
      'Insertion settling: CV=' + (sd / avg * 100).toFixed(0) + '% — data may be less reliable');
  }
  return null;
}

function checkEndOfLife(readings: CgmGlucoseReading[]): CgmQualityEvent | null {
  const withTs = readings.filter(r => r.timestamp);
  if (withTs.length < 8) return null;
  const sorted = withTs.sort((a, b) => parseTimestamp(a.timestamp!)! - parseTimestamp(b.timestamp!)!);
  const lastTime = parseTimestamp(sorted[sorted.length - 1].timestamp!)!;
  const cutoff = lastTime - END_OF_LIFE_HOURS * 3600000;
  const eolObs = sorted.filter(r => parseTimestamp(r.timestamp!)! >= cutoff);
  const baselineObs = sorted.filter(r => parseTimestamp(r.timestamp!)! < cutoff);
  if (baselineObs.length < 4 || eolObs.length < 4) return null;
  const baselineVals = baselineObs.map(r => r.glucose_mgdl * MGDL_TO_MMOL);
  const eolVals = eolObs.map(r => r.glucose_mgdl * MGDL_TO_MMOL);
  const bMean = mean(baselineVals);
  const bCv = bMean > 0 ? stdDev(baselineVals, bMean) / bMean : 0;
  const eMean = mean(eolVals);
  const eCv = eMean > 0 ? stdDev(eolVals, eMean) / eMean : 0;
  if (bCv > 0 && eCv / bCv > END_OF_LIFE_NOISE_RATIO) {
    return makeEvent('sensor_end_of_life', 'suspicious', false, Math.round(eCv / bCv * 100) / 100,
      'EOL CV / baseline CV > ' + END_OF_LIFE_NOISE_RATIO,
      'End-of-life: noise ratio ' + (eCv / bCv).toFixed(1) + 'x — sensor may be near expiry');
  }
  return null;
}

// ============================================================
// L1: 生理边界（SUSP 范围 = 信息性；仅生理不可能 = rejected）
// ============================================================

function checkSuspiciousRange(glucose_mmol: number): CgmQualityEvent | null {
  if (glucose_mmol < SUSP_MIN) {
    return makeEvent('physiological_low', 'suspicious', false, glucose_mmol,
      '< ' + SUSP_MIN + ' mmol/L',
      'Glucose ' + glucose_mmol.toFixed(1) + ' mmol/L in suspicious low range (informational)');
  }
  if (glucose_mmol > SUSP_MAX) {
    return makeEvent('physiological_high', 'suspicious', false, glucose_mmol,
      '> ' + SUSP_MAX + ' mmol/L',
      'Glucose ' + glucose_mmol.toFixed(1) + ' mmol/L in suspicious high range (informational)');
  }
  return null;
}

/** 末尾窗口恒定信号（补充信号；v4.1 冻结覆盖全段时不重复触发） */
function checkConstantSignal(
  vals_mgdl: number[],
  timestamps: (string | undefined)[],
  sampleIntervalMin: number,
): CgmQualityEvent | null {
  if (vals_mgdl.length < 6) return null;

  const constantWindowMin = Math.max(CONSTANT_MIN_WINDOW_MIN, sampleIntervalMin * CONSTANT_WINDOW_MULTIPLIER);
  const minPoints = Math.max(4, Math.ceil(constantWindowMin / sampleIntervalMin));

  const withTs = timestamps.filter((t): t is string => !!t);
  if (withTs.length >= 2) {
    const sorted = [...withTs].sort();
    const lastTime = parseTimestamp(sorted[sorted.length - 1])!;
    const cutoffTime = lastTime - constantWindowMin * 60000;
    const recentIdx = timestamps.reduce<number[]>((acc, ts, i) => {
      if (ts && parseTimestamp(ts)! >= cutoffTime) acc.push(i);
      return acc;
    }, []);
    if (recentIdx.length >= minPoints) {
      const windowVals = recentIdx.map(i => vals_mgdl[i]);
      if (Math.max(...windowVals) - Math.min(...windowVals) === 0) {
        return makeEvent('constant_signal', 'suspicious', true, windowVals[0],
          'Range = 0 mg/dL for >= ' + constantWindowMin + ' min',
          'Constant signal: sensor may be detached');
      }
    }
  } else {
    const windowVals = vals_mgdl.slice(-minPoints);
    if (windowVals.length >= minPoints && Math.max(...windowVals) - Math.min(...windowVals) === 0) {
      return makeEvent('constant_signal', 'suspicious', true, windowVals[0],
        'Range = 0 mg/dL for >= ' + constantWindowMin + ' min',
        'Constant signal: sensor may be detached');
    }
  }
  return null;
}

// ============================================================
// L2: 速率边界（信息性事件，采样间隔感知）
// ============================================================

function checkRateOfChange(
  vals_mmol: number[],
  timestamps: (string | undefined)[],
  sampleIntervalMin: number,
): CgmQualityEvent[] {
  const events: CgmQualityEvent[] = [];
  let consecutive = 0;
  for (let i = 1; i < vals_mmol.length; i++) {
    const dt = (timestamps[i] && timestamps[i - 1])
      ? minutesBetween(timestamps[i - 1]!, timestamps[i]!) : sampleIntervalMin;
    if (dt <= 0) continue;
    const rate = Math.abs(vals_mmol[i] - vals_mmol[i - 1]) / dt;
    if (rate > ABERRANT_RATE) {
      consecutive++;
      if (consecutive >= 2) {
        events.push(makeEvent('rate_of_change_aberrant', 'suspicious', false,
          Math.round(rate * 100) / 100,
          '> ' + ABERRANT_RATE + ' mmol/L/min',
          'Aberrant rate: ' + rate.toFixed(2) + ' x' + consecutive));
      }
    } else {
      consecutive = 0;
    }
  }
  return events;
}

function checkShortTermFluctuation(
  vals_mmol: number[],
  timestamps: (string | undefined)[],
  sampleIntervalMin: number,
): CgmQualityEvent | null {
  const windowMin = sampleIntervalMin * FLUCTUATION_WINDOW_POINTS;
  for (let i = 0; i < vals_mmol.length; i++) {
    const startTime = timestamps[i] ? parseTimestamp(timestamps[i]!) : null;
    const windowVals: number[] = [vals_mmol[i]];
    for (let j = i + 1; j < vals_mmol.length; j++) {
      const elapsed = (startTime && timestamps[j])
        ? minutesBetween(timestamps[i]!, timestamps[j]!) : (j - i) * sampleIntervalMin;
      if (elapsed > windowMin) break;
      windowVals.push(vals_mmol[j]);
    }
    if (windowVals.length >= 2) {
      const rng = Math.max(...windowVals) - Math.min(...windowVals);
      if (rng > FLUCTUATION_THRESHOLD) {
        return makeEvent('rate_of_change_aberrant', 'suspicious', false,
          Math.round(rng * 10) / 10,
          '> ' + FLUCTUATION_THRESHOLD + ' mmol/L / ' + windowMin + 'min',
          'Fluctuation: ' + rng.toFixed(1) + ' mmol/L in ' + windowMin + 'min');
      }
    }
  }
  return null;
}

function checkPressureArtifact(
  vals_mmol: number[],
  timestamps: (string | undefined)[],
  sampleIntervalMin: number,
): CgmQualityEvent | null {
  for (let i = 0; i < vals_mmol.length; i++) {
    if (vals_mmol[i] < PRESSURE_DROP) {
      for (let j = i + 1; j < vals_mmol.length; j++) {
        const dt = (timestamps[i] && timestamps[j])
          ? minutesBetween(timestamps[i]!, timestamps[j]!) : (j - i) * sampleIntervalMin;
        if (dt > PRESSURE_WINDOW_MIN) break;
        if (vals_mmol[j] - vals_mmol[i] > PRESSURE_REBOUND) {
          return makeEvent('pressure_artifact', 'suspicious', false,
            Math.round((vals_mmol[j] - vals_mmol[i]) * 10) / 10,
            'Drop < ' + PRESSURE_DROP + ' then rebound > ' + PRESSURE_REBOUND + ' in ' + PRESSURE_WINDOW_MIN + 'min',
            'Pressure artifact: ' + vals_mmol[i].toFixed(1) + ' -> ' + vals_mmol[j].toFixed(1));
        }
      }
      break;
    }
  }
  return null;
}

function checkTrendInconsistency(
  vals_mmol: number[],
  timestamps: (string | undefined)[],
  sampleIntervalMin: number,
): CgmQualityEvent | null {
  if (vals_mmol.length < 6) return null;
  let reversals = 0;
  let lastDir: 'up' | 'down' | null = null;
  for (let i = 1; i < vals_mmol.length; i++) {
    const diff = vals_mmol[i] - vals_mmol[i - 1];
    if (Math.abs(diff) < 0.1) continue;
    const dir: 'up' | 'down' = diff > 0 ? 'up' : 'down';
    if (lastDir && dir !== lastDir) reversals++;
    lastDir = dir;
  }
  const totalHours = timestamps.filter((t): t is string => !!t).length >= 2
    ? (() => {
        const withTs = timestamps.filter((t): t is string => !!t).sort();
        return minutesBetween(withTs[0], withTs[withTs.length - 1]) / 60;
      })()
    : vals_mmol.length * sampleIntervalMin / 60;
  if (totalHours > 0 && reversals / totalHours > MAX_REVERSALS_PER_HOUR) {
    return makeEvent('trend_inconsistency', 'suspicious', false,
      Math.round(reversals / totalHours * 10) / 10,
      '> ' + MAX_REVERSALS_PER_HOUR + ' rev/h',
      'Trend reversals: ' + (reversals / totalHours).toFixed(1) + ' per hour');
  }
  return null;
}

// ============================================================
// L3: 统计异常（全部信息性事件）
// ============================================================

function checkCusumShift(vals_mmol: number[]): CgmQualityEvent | null {
  if (vals_mmol.length < 10) return null;
  const avg = mean(vals_mmol);
  const sigma = stdDev(vals_mmol, avg);
  if (sigma <= 0) return null;
  let cp = 0, cn = 0;
  for (const v of vals_mmol) {
    const z = (v - avg) / sigma;
    cp = Math.max(0, cp + z - CUSUM_K);
    cn = Math.max(0, cn - z - CUSUM_K);
    if (cp > CUSUM_H || cn > CUSUM_H) {
      return makeEvent('cusum_shift', 'suspicious', false,
        Math.round(Math.max(cp, cn) * 10) / 10,
        'CUSUM > ' + CUSUM_H, 'CUSUM shift: ' + Math.max(cp, cn).toFixed(1));
    }
  }
  return null;
}

function checkEwmaOutOfControl(vals_mmol: number[]): CgmQualityEvent | null {
  if (vals_mmol.length < 10) return null;
  const avg = mean(vals_mmol);
  const sigma = stdDev(vals_mmol, avg);
  if (sigma <= 0) return null;
  let ewma = avg;
  const cl = EWMA_L * sigma * Math.sqrt(EWMA_LAMBDA / (2 - EWMA_LAMBDA));
  for (const v of vals_mmol) {
    ewma = EWMA_LAMBDA * v + (1 - EWMA_LAMBDA) * ewma;
    if (Math.abs(ewma - avg) > cl) {
      return makeEvent('ewma_out_of_control', 'suspicious', false,
        Math.round(Math.abs(ewma - avg) * 100) / 100,
        '|EWMA - mu| > ' + cl.toFixed(2),
        'EWMA out of control: ' + Math.abs(ewma - avg).toFixed(2));
    }
  }
  return null;
}

function checkIqrOutliers(vals_mmol: number[]): CgmQualityEvent[] {
  const events: CgmQualityEvent[] = [];
  if (vals_mmol.length < 4) return events;
  const sorted = [...vals_mmol].sort((a, b) => a - b);
  const q1 = sorted[Math.floor(sorted.length / 4)];
  const q3 = sorted[Math.floor(3 * sorted.length / 4)];
  const iqr = q3 - q1;
  if (iqr <= 0) return events;
  const lb = q1 - IQR_MULTIPLIER * iqr;
  const ub = q3 + IQR_MULTIPLIER * iqr;
  for (const v of vals_mmol) {
    if (v < lb || v > ub) {
      events.push(makeEvent('iqr_outlier', 'suspicious', false,
        Math.round(v * 10) / 10,
        'IQR [' + lb.toFixed(1) + ', ' + ub.toFixed(1) + ']',
        'IQR outlier: ' + v.toFixed(1)));
    }
  }
  return events;
}

function checkModifiedZScores(vals_mmol: number[]): CgmQualityEvent[] {
  const events: CgmQualityEvent[] = [];
  if (vals_mmol.length < 5) return events;
  const sorted = [...vals_mmol].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const absDevs = sorted.map(v => Math.abs(v - median)).sort((a, b) => a - b);
  const mad = absDevs[Math.floor(absDevs.length / 2)];
  if (mad <= 0) return events;
  for (const v of vals_mmol) {
    const mz = 0.6745 * Math.abs(v - median) / mad;
    if (mz > MOD_Z_THRESHOLD) {
      events.push(makeEvent('modified_zscore_outlier', 'suspicious', false,
        Math.round(mz * 10) / 10,
        '|Mi| > ' + MOD_Z_THRESHOLD,
        'Modified Z-score: ' + mz.toFixed(1)));
    }
  }
  return events;
}

function checkSensorDrift(vals_mmol: number[]): CgmQualityEvent | null {
  if (vals_mmol.length < DRIFT_CONSECUTIVE_MIN) return null;
  const avg = mean(vals_mmol);
  const sigma = stdDev(vals_mmol, avg);
  if (sigma <= 0) return null;
  let consecutive = 0;
  for (const v of vals_mmol) {
    if (Math.abs(v - avg) > DRIFT_SIGMA * sigma) {
      consecutive++;
      if (consecutive >= DRIFT_CONSECUTIVE_MIN) {
        return makeEvent('sensor_drift', 'suspicious', false,
          Math.round(Math.abs(v - avg) * 10) / 10,
          consecutive + ' pts > ' + DRIFT_SIGMA + 'sigma',
          'Sensor drift: ' + consecutive + ' consecutive points beyond ' + DRIFT_SIGMA + 'sigma');
      }
    } else {
      consecutive = 0;
    }
  }
  return null;
}

function checkStaleData(
  timestamps: (string | undefined)[],
  referenceTime?: Date,
): CgmQualityEvent | null {
  if (!referenceTime) return null;
  const withTs = timestamps.filter((t): t is string => !!t);
  if (withTs.length === 0) return null;
  const sorted = [...withTs].sort();
  const lastTime = parseTimestamp(sorted[sorted.length - 1])!;
  const hoursSince = (referenceTime.getTime() - lastTime) / 3600000;
  if (hoursSince > STALE_HOURS) {
    return makeEvent('stale_data', 'suspicious', false,
      Math.round(hoursSince * 10) / 10,
      '> ' + STALE_HOURS + ' hours',
      'Stale data: ' + hoursSince.toFixed(1) + 'h since last reading');
  }
  return null;
}

function checkImpossibleTIR(
  vals_mmol: number[],
  timestamps: (string | undefined)[],
  sampleIntervalMin: number,
): CgmQualityEvent | null {
  if (vals_mmol.length < 2) return null;
  const withTs = timestamps.filter((t): t is string => !!t);
  let totalHours: number;
  if (withTs.length >= 2) {
    const sorted = [...withTs].sort();
    totalHours = minutesBetween(sorted[0], sorted[sorted.length - 1]) / 60;
  } else {
    totalHours = vals_mmol.length * sampleIntervalMin / 60;
  }
  if (totalHours < IMPOSSIBLE_TIR_HOURS) return null;
  if (vals_mmol.every(v => v >= TIR_LOW && v <= TIR_HIGH)) {
    return makeEvent('statistical_outlier', 'suspicious', false, 100,
      'TIR = 100% for ' + Math.round(totalHours) + 'h',
      'Impossible TIR=100% for ' + Math.round(totalHours) + ' hours');
  }
  return null;
}

// ============================================================
// L4: AGATA 风险指标 + 平滑一致性（信息性事件）
// ============================================================

function computeAgataMetrics(
  vals_mmol: number[],
  sampleIntervalMin: number,
): AgataRiskMetrics | null {
  if (vals_mmol.length < 3) return null;
  const avg = mean(vals_mmol);
  const sd = stdDev(vals_mmol, avg);
  const cv = avg > 0 ? (sd / avg) * 100 : 0;

  let lbgi = 0, hbgi = 0;
  const risks: number[] = [];
  for (const v of vals_mmol) {
    const bgMgdl = Math.max(v, 0.1) * MMOL_TO_MGDL;
    const logVal = Math.log(bgMgdl);
    const fBg = 1.509 * (Math.pow(logVal, 1.084) - 5.381);
    const risk = 10 * fBg * fBg;
    risks.push(risk);
    if (v < TIR_LOW) lbgi += risk;
    else if (v > TIR_HIGH) hbgi += risk;
  }
  lbgi /= vals_mmol.length;
  hbgi /= vals_mmol.length;

  const lowRisks = risks.filter((_, i) => vals_mmol[i] < TIR_LOW);
  const highRisks = risks.filter((_, i) => vals_mmol[i] > TIR_HIGH);
  const adrr = (lowRisks.length > 0 ? Math.max(...lowRisks) : 0)
    + (highRisks.length > 0 ? Math.max(...highRisks) : 0);

  // 修正 C：CONGA 间隔按采样间隔缩放（标准 = 60 分钟）
  const congaLag = Math.max(1, Math.round(CONGA_WINDOW_MIN / sampleIntervalMin));
  const congaDiffs: number[] = [];
  for (let i = congaLag; i < vals_mmol.length; i++) {
    congaDiffs.push(vals_mmol[i] - vals_mmol[i - congaLag]);
  }
  const conga = congaDiffs.length > 1 ? stdDev(congaDiffs) : 0;

  return {
    lbgi: Math.round(lbgi * 100) / 100,
    hbgi: Math.round(hbgi * 100) / 100,
    adrr: Math.round(adrr * 100) / 100,
    conga: Math.round(conga * 100) / 100,
    cvPercent: Math.round(cv * 10) / 10,
    meanGlucose: Math.round(avg * 10) / 10,
    stdGlucose: Math.round(sd * 10) / 10,
    meanGlucoseMgdl: Math.round(avg * MMOL_TO_MGDL),
    stdGlucoseMgdl: Math.round(sd * MMOL_TO_MGDL),
  };
}

function checkAgataAnomalies(metrics: AgataRiskMetrics): CgmQualityEvent[] {
  const events: CgmQualityEvent[] = [];
  if (metrics.lbgi > LBGI_HIGH) {
    events.push(makeEvent('statistical_outlier', 'suspicious', false, metrics.lbgi,
      'LBGI > ' + LBGI_HIGH, 'LBGI ' + metrics.lbgi + ' > ' + LBGI_HIGH));
  }
  if (metrics.hbgi > HBGI_HIGH) {
    events.push(makeEvent('statistical_outlier', 'suspicious', false, metrics.hbgi,
      'HBGI > ' + HBGI_HIGH, 'HBGI ' + metrics.hbgi + ' > ' + HBGI_HIGH));
  }
  if (metrics.adrr > ADRR_HIGH) {
    events.push(makeEvent('statistical_outlier', 'suspicious', false, metrics.adrr,
      'ADRR > ' + ADRR_HIGH, 'ADRR ' + metrics.adrr + ' > ' + ADRR_HIGH));
  }
  if (metrics.cvPercent > CV_IMPLAUSIBLE) {
    events.push(makeEvent('statistical_outlier', 'suspicious', false, metrics.cvPercent,
      'CV > ' + CV_IMPLAUSIBLE + '%', 'CV ' + metrics.cvPercent + '% > ' + CV_IMPLAUSIBLE + '%'));
  }
  return events;
}

function checkSmoothingConsistency(vals_mmol: number[]): CgmQualityEvent | null {
  if (vals_mmol.length < 3) return null;
  const alpha = 0.2;
  const smoothed: number[] = [vals_mmol[0]];
  for (let i = 1; i < vals_mmol.length; i++) {
    smoothed.push(alpha * vals_mmol[i] + (1 - alpha) * smoothed[i - 1]);
  }
  let maxDev = 0;
  for (let i = 0; i < vals_mmol.length; i++) {
    const dev = Math.abs(vals_mmol[i] - smoothed[i]);
    if (dev > maxDev) maxDev = dev;
  }
  if (maxDev > SMOOTHING_DEV_THRESHOLD) {
    return makeEvent('iqr_outlier', 'suspicious', false, Math.round(maxDev * 10) / 10,
      'Smooth deviation > ' + SMOOTHING_DEV_THRESHOLD + ' mmol/L',
      'Smoothing deviation: ' + maxDev.toFixed(1) + ' mmol/L');
  }
  return null;
}

// ============================================================
// 主入口
// ============================================================

/**
 * 检测 CGM 传感器数据中的异常值。
 *
 * 安全判定规则（v4.3，v4.1 生产规则移植）：
 *   - qualityLevel 由 v4.1 9 类特征层驱动（真值验证 Kappa 0.875）
 *   - 生理不可能值（<1.0 / >30.0 mmol/L）→ rejected（覆盖 v4.1）
 *   - L0/L2/L3/L4 + SUSP 范围全部为 informationalEvents，不参与安全判定
 *   - 所有基于时间的阈值按采样间隔自动缩放
 *   - 短佩戴（< 3 天或 < 24 点）不判数据不足
 *
 * @param readings - CGM 血糖读数数组（mg/dL）
 * @param options - 检测选项
 * @param options.sampleIntervalMinutes - 主导采样间隔（分钟），默认 5
 * @param options.sensorMaxDays - 传感器最大有效期（天），默认 14
 * @param options.referenceTime - 参考时间（用于陈旧数据检测）
 */
export function detectCgmAnomalies(
  readings: CgmGlucoseReading[],
  options: CgmDetectionOptions = {},
): CgmAnomalyReport {
  const sampleIntervalMin = options.sampleIntervalMinutes ?? DEFAULT_SAMPLE_INTERVAL_MIN;
  const sensorMaxDays = options.sensorMaxDays ?? DEFAULT_SENSOR_MAX_DAYS;
  const referenceTime = options.referenceTime;
  const gapThresholdMin = sampleIntervalMin * DATA_GAP_MULTIPLIER;

  const events: CgmQualityEvent[] = [];

  if (readings.length === 0) {
    return {
      qualityLevel: 'valid', sensorLikelyFaulty: false,
      events: [], actionableEvents: [], informationalEvents: [],
      summary: 'No CGM data',
    };
  }

  const vals_mgdl = readings.map(r => r.glucose_mgdl);
  const vals_mmol = vals_mgdl.map(v => v * MGDL_TO_MMOL);
  const timestamps = readings.map(r => r.timestamp);

  // ===== v4.1 特征层（主判定）=====
  const v41Features = computeV41Features(vals_mgdl, timestamps, sampleIntervalMin);
  const { events: v41Events, level: v41Level } = checkV41(v41Features);
  events.push(...v41Events);

  // ===== 生理不可能值（rejected，覆盖 v4.1）=====
  let hasPhysioImpossible = false;
  for (const v of vals_mmol) {
    if (v < PHYSIO_MIN || v > PHYSIO_MAX) {
      hasPhysioImpossible = true;
      events.push(makeEvent(
        v < PHYSIO_MIN ? 'physiological_low' : 'physiological_high',
        'rejected', true, v,
        v < PHYSIO_MIN ? '< ' + PHYSIO_MIN : '> ' + PHYSIO_MAX,
        'Physiologically impossible: ' + v.toFixed(1) + ' mmol/L',
      ));
    }
  }

  // ===== 信息性层（L0）=====
  events.push(...checkDataGaps(readings, gapThresholdMin));
  const e1 = checkSensorExpiry(readings, sensorMaxDays); if (e1) events.push(e1);
  const { completeness, event: e2 } = checkDataCompleteness(readings, sampleIntervalMin); if (e2) events.push(e2);
  const e3 = checkInsertionTrauma(readings); if (e3) events.push(e3);
  const e4 = checkEndOfLife(readings); if (e4) events.push(e4);

  // ===== 信息性层（L1 SUSP 范围；恒定信号仅当 v4.1 冻结未触发时补充）=====
  for (const v of vals_mmol) {
    const e = checkSuspiciousRange(v); if (e) events.push(e);
  }
  if (v41Features.flatRuns === 0) {
    const e5 = checkConstantSignal(vals_mgdl, timestamps, sampleIntervalMin); if (e5) events.push(e5);
  }

  // ===== 信息性层（L2）=====
  events.push(...checkRateOfChange(vals_mmol, timestamps, sampleIntervalMin));
  const e6 = checkShortTermFluctuation(vals_mmol, timestamps, sampleIntervalMin); if (e6) events.push(e6);
  const e7 = checkPressureArtifact(vals_mmol, timestamps, sampleIntervalMin); if (e7) events.push(e7);
  const e8 = checkTrendInconsistency(vals_mmol, timestamps, sampleIntervalMin); if (e8) events.push(e8);

  // ===== 信息性层（L3）=====
  const hasIndicator = events.some(
    e => e.faultType === 'rate_of_change_aberrant'
      || e.faultType === 'trend_inconsistency'
      || e.faultType === 'sensor_drift',
  );
  if (hasIndicator) {
    const e9 = checkCusumShift(vals_mmol); if (e9) events.push(e9);
    const e10 = checkEwmaOutOfControl(vals_mmol); if (e10) events.push(e10);
  }
  events.push(...checkIqrOutliers(vals_mmol));
  events.push(...checkModifiedZScores(vals_mmol));
  const e11 = checkSensorDrift(vals_mmol); if (e11) events.push(e11);
  const e12 = checkStaleData(timestamps, referenceTime); if (e12) events.push(e12);
  const e13 = checkImpossibleTIR(vals_mmol, timestamps, sampleIntervalMin); if (e13) events.push(e13);

  // ===== 信息性层（L4）=====
  const agataMetrics = computeAgataMetrics(vals_mmol, sampleIntervalMin);
  if (agataMetrics) events.push(...checkAgataAnomalies(agataMetrics));
  const e14 = checkSmoothingConsistency(vals_mmol); if (e14) events.push(e14);

  // ===== 分类与判定 =====
  const actionableEvents = events.filter(e => e.actionable);
  const informationalEvents = events.filter(e => !e.actionable);

  // 整体等级：生理不可能值 > v4.1 等级
  const qualityLevel: CgmQualityLevel = hasPhysioImpossible ? 'rejected' : v41Level;

  // sensorLikelyFaulty：rejected 或 ≥2 种不同 suspicious 类型
  const suspiciousTypes = new Set(
    actionableEvents.filter(e => e.level === 'suspicious').map(e => e.faultType),
  );
  const sensorLikelyFaulty = qualityLevel === 'rejected' || suspiciousTypes.size >= 2;

  const actionableTypes = [...new Set(actionableEvents.map(e => e.faultType))];
  const summary = qualityLevel === 'rejected'
    ? 'Sensor fault: ' + actionableTypes.join(', ')
    : qualityLevel === 'suspicious'
      ? 'Suspicious: ' + actionableTypes.join(', ')
      : 'OK (' + informationalEvents.length + ' informational events)';

  return {
    qualityLevel, sensorLikelyFaulty,
    events, actionableEvents, informationalEvents,
    agataMetrics: agataMetrics ?? undefined,
    dataCompleteness: completeness,
    summary,
  };
}

export function isGlucosePhysiologicallyPlausible(glucose_mgdl: number): boolean {
  const mmol = glucose_mgdl * MGDL_TO_MMOL;
  return mmol >= PHYSIO_MIN && mmol <= PHYSIO_MAX;
}

export function isGlucoseRateAberrant(
  prev_mgdl: number, curr_mgdl: number, deltaMinutes: number,
): boolean {
  if (deltaMinutes <= 0) return false;
  return Math.abs((curr_mgdl - prev_mgdl) * MGDL_TO_MMOL) / deltaMinutes > ABERRANT_RATE;
}

export function computeAgataRiskMetrics(
  glucose_mgdl_array: number[],
  sampleIntervalMinutes: number = DEFAULT_SAMPLE_INTERVAL_MIN,
): AgataRiskMetrics | null {
  return computeAgataMetrics(
    glucose_mgdl_array.map(v => v * MGDL_TO_MMOL),
    sampleIntervalMinutes,
  );
}

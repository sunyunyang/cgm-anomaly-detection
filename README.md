# CGM Sensor Anomaly Detection (v4.3)

Zero-dependency TypeScript module for CGM sensor data quality detection.

## Calibration

- 493,550 real sensors (Libre 15min / Weitai 1min / Dexcom 5min)
- 100 manually annotated ground truth labels (Kappa 0.875)

## Quick Start

```typescript
import { detectCgmAnomalies } from './cgm-anomaly-detection';

const report = detectCgmAnomalies(readings, {
  sampleIntervalMinutes: 15,  // Libre 3
  sensorMaxDays: 15,
});

console.log(report.qualityLevel);      // valid | suspicious | rejected
console.log(report.sensorLikelyFaulty); // boolean
console.log(report.agataMetrics);      // LBGI/HBGI/ADRR/CONGA/CV
```

## 9-Class Anomaly Feature Layer

| # | Anomaly | Detection | Level |
|---|---------|-----------|-------|
| 1 | Over-wear | Libre>15.5d / Other>21.0d | suspicious |
| 2 | Signal loss | >=2 gaps >4h or >=5 gaps >2h | suspicious |
| 3 | Compression | <2.5 mmol/L >4% (>=3d) | -> rejected |
| 4 | Flat signal | >=1 run >=6h constant | -> rejected |
| 5 | Extreme values | >25/<1.5 ratio >0.5% | suspicious |
| 6 | Fragmented | >=3 incomplete days (>=3d) | -> rejected |
| 7 | Spike bursts | >=8 spikes >=0.8% density | -> rejected |
| 8 | Low drift | mean<5.0 & sd<1.0 | -> rejected |
| 9 | Non-std interval | not in {1,3,5,15} | suspicious |

## Product Configuration

```typescript
// Libre 3 (15min sampling)
detectCgmAnomalies(readings, { sampleIntervalMinutes: 15, sensorMaxDays: 15 });

// Dexcom G6 (5min sampling)
detectCgmAnomalies(readings, { sampleIntervalMinutes: 5, sensorMaxDays: 10 });

// Weitai (1min sampling)
detectCgmAnomalies(readings, { sampleIntervalMinutes: 1, sensorMaxDays: 14 });
```

## Exports

- detectCgmAnomalies(readings, options?) -> CgmAnomalyReport
- isGlucosePhysiologicallyPlausible(glucose_mgdl) -> boolean
- isGlucoseRateAberrant(prev_mgdl, curr_mgdl, deltaMinutes) -> boolean
- computeAgataRiskMetrics(glucose_mgdl_array) -> AgataRiskMetrics

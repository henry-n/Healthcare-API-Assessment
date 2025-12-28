import 'dotenv/config';
import fetch, { Response, type RequestInit } from 'node-fetch';

const API_BASE = 'https://assessment.ksensetech.com/api';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

const API_KEY: string = requireEnv('HEALTH_API_KEY');

// ------------ Types ------------

interface Patient {
  patient_id?: string;
  id?: string | number;

  name?: string;
  age?: number | string | null;
  gender?: string;

  blood_pressure?: string | null; // e.g. "120/80"
  temperature?: number | string | null;

  // others may exist; we don't care for scoring
  [key: string]: unknown;
}

interface BPScoreResult {
  score: number;
  valid: boolean;
}

interface TempScoreResult {
  score: number;
  valid: boolean;
}

interface AgeScoreResult {
  score: number;
  valid: boolean;
}

interface AnalysisResult {
  highRiskPatients: string[];
  feverPatients: string[];
  dataQualityIssues: string[];
}

// ------------ HTTP helper with retry ------------

interface FetchWithRetryOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  maxRetries?: number;
  initialDelayMs?: number;
}

async function fetchWithRetry(
  path: string,
  options: FetchWithRetryOptions = {}
): Promise<any> {
  const {
    method = 'GET',
    body,
    maxRetries = 5,
    initialDelayMs = 300,
  } = options;

  let attempt = 0;

  while (true) {
    try {
      const init: RequestInit = {
        method,
        headers: {
          'x-api-key': API_KEY,
          'Content-Type': 'application/json',
        },
      };

      // Only set body when defined so it's never `undefined`
      if (body !== undefined) {
        init.body = JSON.stringify(body);
      }

      const res: Response = await fetch(`${API_BASE}${path}`, init);

      // Look for retry codes
      if ([429, 500, 503].includes(res.status)) {
        if (attempt >= maxRetries) {
          const txt = await res.text().catch(() => '');
          throw new Error(
            `HTTP ${res.status} after ${attempt + 1} attempts: ${txt}`
          );
        }
        const delay = initialDelayMs * Math.pow(2, attempt); // exponential backoff
        await sleep(delay);
        attempt++;
        continue;
      }

      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${txt}`);
      }

      return res.json();
    } catch (err) {
      if (attempt >= maxRetries) {
        throw err;
      }
      const delay = initialDelayMs * Math.pow(2, attempt);
      await sleep(delay);
      attempt++;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ------------ Pagination over /patients ------------

async function fetchAllPatients(): Promise<Patient[]> {
  const limit = 20; // maximum allowed
  let page = 1;
  const all: Patient[] = [];

  while (true) {
    const query = `/patients?page=${page}&limit=${limit}`;
    const json = await fetchWithRetry(query);

    let patients: Patient[] = [];

    if (Array.isArray(json)) {
      patients = json as Patient[];
    } else if (Array.isArray(json?.data)) {
      patients = json.data as Patient[];
    } else if (Array.isArray(json?.patients)) {
      patients = json.patients as Patient[];
    }

    if (!patients.length) break;

    all.push(...patients);

    const totalPages: number | undefined = json?.total_pages;
    if (typeof totalPages === 'number' && page >= totalPages) break;
    if (patients.length < limit) break;

    page++;
  }

  return all;
}

// ------------ Parsing helpers ------------

interface ParsedNumber {
  valid: boolean;
  value: number | null;
}

function parseNumber(value: unknown): ParsedNumber {
  if (value === null || value === undefined || value === '') {
    return { valid: false, value: null };
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return { valid: false, value: null };
  }
  return { valid: true, value: num };
}

interface ParsedBP {
  valid: boolean;
  systolic: number | null;
  diastolic: number | null;
}

function parseBloodPressure(raw: unknown): ParsedBP {
  if (raw === null || raw === undefined || raw === '') {
    return { valid: false, systolic: null, diastolic: null };
  }

  const str = String(raw);
  const match = str.match(/(\d+)\s*\/\s*(\d+)/); // e.g. "120/80"
  if (!match) {
    return { valid: false, systolic: null, diastolic: null };
  }

  const systolic = Number(match[1]);
  const diastolic = Number(match[2]);

  if (!Number.isFinite(systolic) || !Number.isFinite(diastolic)) {
    return { valid: false, systolic: null, diastolic: null };
  }

  return { valid: true, systolic, diastolic };
}

// ------------ Scoring functions ------------

function scoreBloodPressure(rawBp: unknown): BPScoreResult {
  const parsed = parseBloodPressure(rawBp);
  if (!parsed.valid) return { score: 0, valid: false };

  const s = parsed.systolic as number;
  const d = parsed.diastolic as number;

  const systolicStage = (): number => {
    if (s < 120) return 0; // Normal
    if (s <= 129) return 1; // Elevated
    if (s <= 139) return 2; // Stage 1
    return 3; // Stage 2
  };

  const diastolicStage = (): number => {
    if (d < 80) return 0; // Normal/Elev
    if (d <= 89) return 2; // Stage 1
    return 3; // Stage 2
  };

  const stage = Math.max(systolicStage(), diastolicStage());
  const scoreByStage: Record<number, number> = {
    0: 0,
    1: 1,
    2: 2,
    3: 3,
  };

  return { score: scoreByStage[stage] ?? 0, valid: true };
}

function scoreTemperature(rawTemp: unknown): TempScoreResult {
  const { valid, value: t } = parseNumber(rawTemp);
  if (!valid || t === null) return { score: 0, valid: false };

  if (t <= 99.5) return { score: 0, valid: true }; // Normal
  if (t <= 100.9) return { score: 1, valid: true }; // Low fever
  return { score: 2, valid: true }; // High fever
}

function hasFever(rawTemp: unknown): boolean {
  const { valid, value: t } = parseNumber(rawTemp);
  if (!valid || t === null) return false;
  return t >= 99.6;
}

function scoreAge(rawAge: unknown): AgeScoreResult {
  const { valid, value: age } = parseNumber(rawAge);
  if (!valid || age === null) return { score: 0, valid: false };

  if (age < 40) return { score: 0, valid: true };
  if (age <= 65) return { score: 1, valid: true };
  return { score: 2, valid: true };
}

// ------------ Analysis ------------

function analyzePatients(patients: Patient[]): AnalysisResult {
  const highRiskPatients: string[] = [];
  const feverPatients: string[] = [];
  const dataQualityIssues: string[] = [];

  for (const p of patients) {
    const idRaw = p.patient_id ?? p.id;
    if (idRaw === null || idRaw === undefined || idRaw === '') continue;
    const id = String(idRaw);

    const bpResult = scoreBloodPressure(p.blood_pressure);
    const tempResult = scoreTemperature(p.temperature);
    const ageResult = scoreAge(p.age);

    const totalScore = bpResult.score + tempResult.score + ageResult.score;

    if (totalScore >= 4) {
      highRiskPatients.push(id);
    }

    if (hasFever(p.temperature)) {
      feverPatients.push(id);
    }

    if (!bpResult.valid || !tempResult.valid || !ageResult.valid) {
      dataQualityIssues.push(id);
    }
  }

  return { highRiskPatients, feverPatients, dataQualityIssues };
}

// ------------ Submission ------------

async function submitResults(result: AnalysisResult): Promise<void> {
  const payload = {
    high_risk_patients: result.highRiskPatients,
    fever_patients: result.feverPatients,
    data_quality_issues: result.dataQualityIssues,
  };

  const json = await fetchWithRetry('/submit-assessment', {
    method: 'POST',
    body: payload,
    maxRetries: 3,
  });

  console.log('Submission response from API:');
  console.dir(json, { depth: null });
}

// ------------ Main ------------

async function main(): Promise<void> {
  console.log('Fetching patients...');
  const patients = await fetchAllPatients();
  // console.log(patients)
  console.log(`Fetched ${patients.length} patients`);

  const analysis = analyzePatients(patients);
  console.log('Analysis summary:', analysis);

  console.log('Submitting results...');
  await submitResults(analysis);

  console.log('Done.');
}

main().catch((err) => {
  console.error('Error running assessment script:');
  console.error(err);
  process.exit(1);
});

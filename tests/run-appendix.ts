import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { BpmnModdle } from 'bpmn-moddle';
import { OpenAISemanticChoreoClient, SemanticToBpmnService } from '../src';

export type AppendixListing = {
  index: number;
  label: string;
  caption: string;
  text: string;
};

const TEX_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  'JournalSubmission___ChoreographedPenalties',
  'choreography-penalties.tex'
);
const LISTINGS_PATH = path.resolve(__dirname, '..', 'resource', 'appendix-listings.json');
const OUT_ROOT = path.resolve(__dirname, '..', 'resource', 'appendix-runs');

type CliOptions = {
  listOnly: boolean;
  filter?: string;
  runs: number;
  model?: string;
};

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { listOnly: false, runs: 1 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') {
      opts.listOnly = true;
    } else if (a.startsWith('--runs=')) {
      opts.runs = Math.max(1, Number.parseInt(a.slice('--runs='.length), 10) || 1);
    } else if (a === '--runs' || a === '-r') {
      opts.runs = Math.max(1, Number.parseInt(argv[++i] ?? '1', 10) || 1);
    } else if (a.startsWith('--model=')) {
      opts.model = a.slice('--model='.length);
    } else if (a === '--model' || a === '-m') {
      opts.model = argv[++i];
    } else if (!a.startsWith('-') && !opts.filter) {
      opts.filter = a;
    }
  }
  return opts;
}

function formatRunStamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function extractAppendixListings(tex: string): AppendixListing[] {
  const regex =
    /\\begin\{lstlisting\}\s*\[style=appendixPenaltyRule,([\s\S]*?)\]\s*([\s\S]*?)\\end\{lstlisting\}/g;
  const listings: AppendixListing[] = [];
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = regex.exec(tex)) !== null) {
    idx += 1;
    const header = match[1];
    const body = match[2].trim();
    const labelMatch = header.match(/label\s*=\s*([^\s,\]]+)/);
    const captionMatch = header.match(/caption\s*=\s*\{([^}]+)\}/);
    const rawLabel = labelMatch ? labelMatch[1].replace(/^lst:/, '') : `appendix-${idx}`;
    listings.push({
      index: idx,
      label: rawLabel,
      caption: captionMatch ? captionMatch[1].trim() : rawLabel,
      text: body
    });
  }

  return listings;
}

async function loadOrExportListings(): Promise<AppendixListing[]> {
  try {
    const raw = await fs.readFile(LISTINGS_PATH, 'utf8');
    return JSON.parse(raw) as AppendixListing[];
  } catch {
    const tex = await fs.readFile(TEX_PATH, 'utf8');
    const listings = extractAppendixListings(tex);
    await fs.mkdir(path.dirname(LISTINGS_PATH), { recursive: true });
    await fs.writeFile(LISTINGS_PATH, JSON.stringify(listings, null, 2), 'utf8');
    return listings;
  }
}

async function validateBpmn(xml: string) {
  const moddle = new BpmnModdle();
  const { rootElement, elementsById, warnings } = await moddle.fromXML(xml);
  const root = rootElement as any;
  const choreo = root.rootElements.find((e: any) => e.$type === 'bpmn:Choreography');
  const flow = choreo.flowElements || [];
  const artifacts = choreo.artifacts || [];
  const starts = flow.filter((e: any) => e.$type === 'bpmn:StartEvent');
  const nonCond = starts.filter(
    (s: any) => !(s.eventDefinitions || []).some((d: any) => d.$type === 'bpmn:ConditionalEventDefinition')
  );
  const tasks = flow.filter((e: any) => e.$type === 'bpmn:ChoreographyTask');
  const gws = flow.filter((e: any) => e.$type === 'bpmn:ExclusiveGateway');
  const ends = flow.filter((e: any) => e.$type === 'bpmn:EndEvent');
  const termEnds = ends.filter((e: any) =>
    (e.eventDefinitions || []).some((d: any) => d.$type === 'bpmn:TerminateEventDefinition')
  );
  const annots = artifacts.filter((e: any) => e.$type === 'bpmn:TextAnnotation');
  const plane = root.diagrams[0].plane.planeElement || [];
  const shapes = plane.filter((e: any) => e.$type === 'bpmndi:BPMNShape');
  const bands = shapes.filter((e: any) => e.participantBandKind);
  const nonBandShapes = shapes.filter((e: any) => !e.participantBandKind);

  let overlaps = 0;
  for (let i = 0; i < nonBandShapes.length; i++) {
    for (let j = i + 1; j < nonBandShapes.length; j++) {
      const a = nonBandShapes[i].bounds;
      const b = nonBandShapes[j].bounds;
      if (a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y) {
        overlaps++;
      }
    }
  }

  return {
    warnings: warnings.length,
    ids: Object.keys(elementsById).length,
    parts: (choreo.participants || []).length,
    starts: starts.length,
    nonCond: nonCond.length,
    tasks: tasks.length,
    bands: bands.length,
    gws: gws.length,
    termEnds: termEnds.length,
    plainEnds: ends.length - termEnds.length,
    annots: annots.length,
    overlaps
  };
}

type RunRecord = {
  run: number;
  listingIndex: number;
  label: string;
  status: 'PASS' | 'CHECK' | 'FAIL';
  ms: number;
  bpmnPath?: string;
  stats?: Awaited<ReturnType<typeof validateBpmn>>;
  error?: string;
};

async function run(): Promise<void> {
  const listings = await loadOrExportListings();
  const opts = parseArgs(process.argv.slice(2));

  if (opts.listOnly) {
    for (const l of listings) {
      console.log(`${String(l.index).padStart(2, '0')} | ${l.label} | ${l.caption}`);
    }
    return;
  }

  const targets = opts.filter
    ? listings.filter(
        l => String(l.index) === opts.filter || l.label === opts.filter || l.label.includes(opts.filter!)
      )
    : listings;

  if (targets.length === 0) {
    console.error(`No appendix listing matched "${opts.filter}". Run with --list to see options.`);
    process.exit(1);
  }

  const effectiveModel = opts.model ?? process.env.OPENAI_MODEL ?? 'default';
  const modelSlug = effectiveModel.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const batchDir = path.join(OUT_ROOT, `${formatRunStamp(new Date())}_${modelSlug}`);
  await fs.mkdir(batchDir, { recursive: true });

  console.log(
    `Running ${targets.length} listing(s) x ${opts.runs} run(s) [model=${effectiveModel}] -> ${path.relative(process.cwd(), batchDir)}`
  );

  const client = new OpenAISemanticChoreoClient();
  const service = new SemanticToBpmnService();
  const records: RunRecord[] = [];

  for (let r = 1; r <= opts.runs; r++) {
    const runDir = path.join(batchDir, `run-${r}`);
    await fs.mkdir(runDir, { recursive: true });
    console.log(`\n========== RUN ${r}/${opts.runs} ==========`);

    for (const listing of targets) {
      const prefix = String(listing.index).padStart(2, '0');
      const baseName = `${prefix}-${listing.label}`;
      const jsonPath = path.join(runDir, `${baseName}.json`);
      const bpmnPath = path.join(runDir, `${baseName}.bpmn`);

      console.log(
        `\n[Run ${r}/${opts.runs} | ${prefix}/${String(listings.length).padStart(2, '0')}] ${listing.label} — ${listing.caption}`
      );
      const t0 = Date.now();
      try {
        const spec = await client.extractSemantics(listing.text, opts.model ? { model: opts.model } : {});
        await fs.writeFile(jsonPath, JSON.stringify(spec, null, 2), 'utf8');
        const { xml } = await service.generateXML(spec, bpmnPath);
        const stats = await validateBpmn(xml);
        const ms = Date.now() - t0;
        const status = stats.warnings === 0 && stats.nonCond === 0 && stats.overlaps === 0 ? 'PASS' : 'CHECK';
        console.log(`  ${status} (${ms} ms) -> ${path.relative(process.cwd(), bpmnPath)}`);
        console.log('  stats:', stats);
        records.push({ run: r, listingIndex: listing.index, label: listing.label, status, ms, bpmnPath, stats });
      } catch (err) {
        const ms = Date.now() - t0;
        const error = err instanceof Error ? err.message : String(err);
        console.error(`  FAIL (${ms} ms):`, error);
        records.push({ run: r, listingIndex: listing.index, label: listing.label, status: 'FAIL', ms, error });
      }
    }
  }

  // Summary across runs
  const summaryByListing = targets.map(listing => {
    const rows = records.filter(rec => rec.listingIndex === listing.index);
    const passed = rows.filter(rec => rec.status === 'PASS').length;
    const avgMs = Math.round(rows.reduce((sum, rec) => sum + rec.ms, 0) / Math.max(1, rows.length));
    const topologies = Array.from(
      new Set(
        rows
          .filter(rec => rec.stats)
          .map(rec => `starts=${rec.stats!.starts},tasks=${rec.stats!.tasks},gws=${rec.stats!.gws}`)
      )
    );
    return {
      index: listing.index,
      label: listing.label,
      passed,
      total: rows.length,
      avgMs,
      consistentTopology: topologies.length <= 1,
      topologies
    };
  });

  const summaryPath = path.join(batchDir, 'summary.json');
  await fs.writeFile(
    summaryPath,
    JSON.stringify({ model: effectiveModel, runs: opts.runs, summaryByListing, records }, null, 2),
    'utf8'
  );

  console.log('\n========== SUMMARY ==========');
  for (const s of summaryByListing) {
    const prefix = String(s.index).padStart(2, '0');
    console.log(
      `  [${prefix}] ${s.label}: ${s.passed}/${s.total} PASS | avg ${s.avgMs} ms | topology: ${s.topologies.join(' ; ') || 'N/A'}`
    );
  }
  console.log(`Saved summary to ${path.relative(process.cwd(), summaryPath)}`);
}

run().catch(err => {
  console.error(err);
  process.exitCode = 1;
});

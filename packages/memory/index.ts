/**
 * Memory v2 — Multi-Layered Knowledge Intelligence
 *
 * MemoryManager v2 facade providing:
 *   - remember(content, type, metadata) — auto-embeds, stores in SQLite
 *   - recall(query, options)            — hybrid FTS5 + vector search
 *   - forget(id)                        — soft delete with version history
 *   - getContext(tokenBudget)           — context window assembly for prompt injection
 *
 * Storage: SQLite with WAL mode, FTS5 full-text search, optional nomic-embed-text embeddings.
 * Backwards-compatible with v1 API (MemoryManager class with same method signatures).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { admitText } from "./admission.js";
import {
	type EmbeddingProvider,
	NullEmbeddingProvider,
	OllamaEmbeddingProvider,
	getEmbeddingProvider,
} from "./embeddings.js";
import {
	type ExtractedEntity,
	type ExtractedRelationship,
	type ExtractionResult,
	extractFromToolResult,
	extractPreferencesFromMessage,
} from "./extractor.js";
import { type Entity, KnowledgeGraph, type Relationship, type SubgraphResult } from "./graph.js";
import { type MigrationResult, migrateV1ToV2 } from "./migrate.js";
import { prepareProjectMemoryDir, projectMemoryDir } from "./project-state.js";
import {
	PromotionManager,
	type PromotionResult,
	boostEvidence,
	daysUntilArchival,
	isPromoted,
	softUnlearn,
} from "./promote.js";
import { type RecallOptions, SemanticRecall, createSemanticRecall } from "./recall.js";
import { MemoryStore } from "./store.js";
import { syncedNoteEntry } from "./synced-note.js";
import {
	type ConsolidationLevel,
	type ContextEntry,
	type ContextWindow,
	type ContextWindowOptions,
	type CoreCategory,
	type CoreMemory,
	type EpisodicMemory,
	type LearningType,
	type Memory,
	type MemoryScope,
	type MemoryType,
	type MemoryWithEvidence,
	type PeerRepresentation,
	type ProceduralMemory,
	type ProceduralStep,
	type SearchOptions,
	type SearchResult,
	type SemanticCategory,
	type SemanticMemory,
	type SourceType,
	type V1MemoryEntry,
	type V1RecallResult,
	type WorkingMemory,
	effectiveImportance,
	estimateTokens,
	generateId,
} from "./types.js";

// ── Re-exports ────────────────────────────────────────────────────────

export type {
	Memory,
	MemoryType,
	MemoryScope,
	SourceType,
	SemanticCategory,
	CoreCategory,
	SearchOptions,
	SearchResult,
	ContextWindowOptions,
	ContextWindow,
	ContextEntry,
	CoreMemory,
	EpisodicMemory,
	SemanticMemory,
	ProceduralStep,
	WorkingMemory,
	V1MemoryEntry,
	V1RecallResult,
	MigrationResult,
	EmbeddingProvider,
};

export {
	generateId,
	estimateTokens,
	effectiveImportance,
	MemoryStore,
	OllamaEmbeddingProvider,
	NullEmbeddingProvider,
	getEmbeddingProvider,
	migrateV1ToV2,
	KnowledgeGraph,
	extractFromToolResult,
	extractPreferencesFromMessage,
	// Promotion and semantic recall
	PromotionManager,
	isPromoted,
	daysUntilArchival,
	softUnlearn,
	boostEvidence,
	SemanticRecall,
	createSemanticRecall,
};

// ── Health, Checkpointing, Contradictions ────────────────────────────
export { memoryHealth, type MemoryHealth } from "./health.js";
export { checkpoint, rollback, listCheckpoints } from "./checkpoint.js";
// Knowledge-graph enums (VIDEO-INGESTION spec 9.4) and the video lane (#2633).
export type { EntityType, RelationshipType } from "./graph.js";
// Flow brain_store bridge (#2754 step 3): map the kernel KG onto Flow's owned
// personal knowledge graph (/brain API), with idempotent ids + provenance-hash parity.
export {
	toBrainEntity,
	fromBrainEntity,
	toBrainSyncBundle,
	deterministicEntityId,
	brainContentHash,
	entityContentHash,
	KERNEL_BRAIN_SOURCE,
	type BrainEntityPayload,
	type BrainEdgePayload,
	type BrainSyncBundle,
} from "./flow-sync.js";
// Flow brain sync client (#2754 step 3, wave 2): the network loop that walks a
// project subgraph and POSTs it to the relay's /brain API. Local-first, fail-closed.
export {
	FlowBrainSyncClient,
	isLoopbackUrl,
	type FetchLike,
	type FlowSyncClientOptions,
	type SyncReport,
	type SyncFailure,
	type SyncFailureKind,
} from "./flow-sync-client.js";
export {
	extractFromVideo,
	fuseTimeline,
	intervalsOverlap,
	ingestVideoToGraph,
	type VideoExtractorOptions,
	type VideoTripleExtractorFn,
	type VideoIngestResult,
	type VideoModality,
	type VideoProvenance,
} from "./video-extractor.js";
export {
	detectContradictions,
	resolveContradiction,
	type Contradiction,
} from "./contradictions.js";
export {
	recordProcedure,
	recordFailure,
	findProcedures,
	getTopProcedures,
	type ProceduralMemory,
} from "./procedural.js";
export {
	enqueue,
	acquireLease,
	completeLease,
	failLease,
	pendingCount,
	type Job,
} from "./queue.js";
export {
	createSharedMemoryBus,
	getSharedMemoryBus,
	resetSharedMemoryBus,
	type SharedMemoryBus,
	type MemorySource,
	type ScopedMemoryOptions,
	type ConversationEntry,
} from "./bus.js";
export {
	lintMemory,
	lintReportToMarkdown,
	type LintReport,
	type OrphanEntity,
	type StaleMemory,
	type BrokenReference,
} from "./lint.js";
export {
	WikiGenerator,
	slugify,
	type WikiPage,
	type WikiIndex,
	type WikiLog,
} from "./wiki.js";
export {
	ComputerUseTraceStore,
	defaultTraceDbPath,
	defaultTracesDir,
	type TraceOutcome,
	type PerceptionKind,
	type TraceStartParams,
	type TraceCloseParams,
	type AppendStepParams,
	type TraceRow,
	type TraceStepRow,
	type FullTrace,
} from "./computer-use-traces.js";

export type {
	PromotionResult,
	RecallOptions,
	ConsolidationLevel,
	LearningType,
	MemoryWithEvidence,
	PeerRepresentation,
};

export type {
	Entity,
	Relationship,
	SubgraphResult,
	ExtractionResult,
	ExtractedEntity,
	ExtractedRelationship,
};

// ── V1 Compatibility Types ────────────────────────────────────────────

/** V1 MemoryLayer alias */
export type MemoryLayer = "session" | "project" | "global";

export interface MemoryEntry {
	id: string;
	fact: string;
	layer: MemoryLayer;
	tags: string[];
	createdAt: string;
	source?: string;
	/** Synced notes only: the file it came from. */
	notePath?: string;
}

export interface RecallResult {
	entry: MemoryEntry;
	score: number;
}

// ── Remember Options ──────────────────────────────────────────────────

export interface RememberOptions {
	type?: MemoryType;
	scope?: MemoryScope;
	importance?: number;
	source?: SourceType;
	sourceId?: string;
	tags?: string[];
	category?: SemanticCategory | CoreCategory;
	key?: string;
	confidence?: number;
}

// ── MemoryManager v2 ─────────────────────────────────────────────────

export class MemoryManager {
	private projectStore: MemoryStore | null = null;
	private globalStore: MemoryStore | null = null;
	private workingDirectory: string;
	private workingMemoryCache: Map<string, WorkingMemory> = new Map();
	private embeddingProvider: EmbeddingProvider | null = null;
	private initialized = false;
	private graph: KnowledgeGraph | null = null;

	// V1 compat paths
	private projectJsonlPath: string;
	private globalJsonlPath: string;

	private userId: string | null = null;

	constructor(workingDirectory: string) {
		this.workingDirectory = workingDirectory;
		const globalDataDir = process.env.EIGHT_DATA_DIR || path.join(os.homedir(), ".8gent");
		// No free state dir: the v1 file goes to the temp dir, never into the repo.
		this.projectJsonlPath = path.join(
			projectMemoryDir(workingDirectory) ?? path.join(os.tmpdir(), `8gent-no-state-${process.pid}`),
			"project.jsonl",
		);
		this.globalJsonlPath = path.join(globalDataDir, "memory", "global.jsonl");
	}

	/**
	 * Set the user ID for user-scoped memory operations.
	 * User-scoped memories get a 1.5x relevance boost during recall.
	 */
	setUserId(userId: string): void {
		this.userId = userId;
	}

	/**
	 * Initialize SQLite stores and embedding provider.
	 * Called lazily on first operation, or explicitly for eager init.
	 */
	async init(): Promise<void> {
		if (this.initialized) return;

		try {
			// Initialize embedding provider
			this.embeddingProvider = await getEmbeddingProvider();

			// Create project store
			const projectDbDir = prepareProjectMemoryDir(this.workingDirectory);
			if (projectDbDir) ensureDir(projectDbDir);
			// A null dir (every hash taken by another repo) falls back to an in-memory store.
			const projectDbPath = projectDbDir ? path.join(projectDbDir, "memory.db") : ":memory:";
			this.projectStore = new MemoryStore(projectDbPath, this.embeddingProvider);

			// Create global store (EIGHT_DATA_DIR for cloud deployments)
			const globalBase = process.env.EIGHT_DATA_DIR || path.join(os.homedir(), ".8gent");
			const globalDbDir = path.join(globalBase, "memory");
			ensureDir(globalDbDir);
			const globalDbPath = path.join(globalDbDir, "memory.db");
			// Run from HOME (or EIGHT_DATA_DIR's parent) and both paths name one
			// file. Share the store so it has one SQLite handle and one count.
			this.globalStore =
				projectDbDir && fs.realpathSync(projectDbDir) === fs.realpathSync(globalDbDir)
					? this.projectStore
					: new MemoryStore(globalDbPath, this.embeddingProvider);

			this.initialized = true;
		} catch (error) {
			// SQLite might not be available — fall back to v1 behavior
			console.error("[memory-v2] Failed to initialize SQLite stores:", error);
			this.initialized = false;
		}
	}

	// ── Core API ──────────────────────────────────────────────────────

	/**
	 * Store a memory. Auto-classifies, embeds, and persists.
	 * Returns the memory ID.
	 *
	 * V1 compatible: remember(fact, "project", { tags, source })
	 * V2 enhanced:   remember(content, "semantic", { scope: "project", importance: 0.8 })
	 */
	async remember(
		content: string,
		typeOrLayer: MemoryType | MemoryLayer,
		options?: RememberOptions & { tags?: string[]; source?: string },
	): Promise<string> {
		await this.init();

		// The v1 session layer writes to workingMemoryCache and never reaches
		// store.write(), so the store's gate does not cover it.
		content = admitText(content, "memory content");

		// Detect v1-style call: layer = "session" | "project" | "global"
		if (typeOrLayer === "session" || typeOrLayer === "project" || typeOrLayer === "global") {
			return this._rememberV1(content, typeOrLayer as MemoryLayer, options);
		}

		const memoryType = typeOrLayer as MemoryType;
		const scope = options?.scope ?? "project";
		const now = Date.now();

		const memory = this._buildMemory(content, memoryType, scope, now, options);
		const store = this._getStore(scope);

		if (store) {
			return store.write(memory);
		}

		// Fallback: write to JSONL (v1 style)
		return this._rememberV1(content, scope === "global" ? "global" : "project", options);
	}

	/**
	 * Hybrid search across all memory layers.
	 * Returns results sorted by relevance.
	 *
	 * V1 compatible: recall(query, 10) — returns RecallResult[]
	 * V2 enhanced:   recall(query, { types, scope, minImportance }) — returns SearchResult[]
	 */
	async recall(
		query: string,
		limit: number,
		v1Options?: SearchOptions,
	): Promise<RecallResult[]>;
	async recall(query: string, options?: SearchOptions): Promise<SearchResult[]>;
	async recall(
		query: string,
		optionsOrLimit?: SearchOptions | number,
		v1Options?: SearchOptions,
	): Promise<SearchResult[] | RecallResult[]> {
		await this.init();

		// V1 compat: recall(query, limit)
		if (typeof optionsOrLimit === "number") {
			return this._recallV1(query, optionsOrLimit, v1Options);
		}

		const options = optionsOrLimit ?? {};
		const results: SearchResult[] = [];

		// Search project store
		if (this.projectStore) {
			const projectResults = await this.projectStore.recall(query, options);
			results.push(...projectResults);
		}

		// Search global store
		const globalStore = this._distinctGlobalStore();
		if (globalStore) {
			const globalResults = await globalStore.recall(query, options);
			results.push(...globalResults);
		}

		// Check working memory cache
		if (!options.types || options.types.includes("working")) {
			const workingResults = this._searchWorkingMemory(query);
			results.push(...workingResults);
		}

		// Deduplicate by ID and sort
		const seen = new Set<string>();
		const unique = results.filter((r) => {
			if (seen.has(r.memory.id)) return false;
			seen.add(r.memory.id);
			return true;
		});

		unique.sort((a, b) => b.score - a.score);
		return unique.slice(0, options.limit ?? 10);
	}

	/**
	 * Soft delete a memory with version history.
	 * Returns true if the memory was found and deleted.
	 */
	async forget(id: string, reason?: string): Promise<boolean> {
		await this.init();

		// Try working memory
		if (this.workingMemoryCache.has(id)) {
			this.workingMemoryCache.delete(id);
			return true;
		}

		// Try project store
		if (this.projectStore?.forget(id, reason)) return true;

		// Try global store
		if (this.globalStore?.forget(id, reason)) return true;

		return false;
	}

	/**
	 * Update an existing memory.
	 */
	async update(
		id: string,
		updates: Partial<Memory>,
		reason: string,
		changedBy = "user",
	): Promise<boolean> {
		await this.init();

		if (this.projectStore?.update(id, updates, reason, changedBy)) return true;
		if (this.globalStore?.update(id, updates, reason, changedBy)) return true;

		return false;
	}

	// ── Context Assembly ──────────────────────────────────────────────

	/**
	 * Assemble context for prompt injection within a token budget.
	 *
	 * Budget allocation:
	 *   15% — Working memory (active session context)
	 *   25% — Core knowledge (architecture, conventions)
	 *   30% — Semantic facts (preferences, patterns)
	 *   30% — Episodic events (what happened recently)
	 */
	async getContext(
		optionsOrMaxTokens?: ContextWindowOptions | number,
	): Promise<ContextWindow | string> {
		await this.init();

		// V1 compat: getContext(maxTokens) returns string
		if (typeof optionsOrMaxTokens === "number") {
			const result = await this._assembleContext({
				maxTokens: optionsOrMaxTokens,
			});
			return result.text;
		}

		// V2: returns full ContextWindow
		if (optionsOrMaxTokens === undefined) {
			return this._assembleContext({});
		}
		return this._assembleContext(optionsOrMaxTokens);
	}

	// ── Working Memory ────────────────────────────────────────────────

	/**
	 * Set a working memory entry (session-scoped, TTL-based).
	 */
	setWorkingMemory(
		sessionId: string,
		key: string,
		value: string,
		options?: { priority?: number; ttlMs?: number },
	): string {
		const now = Date.now();
		const ttlMs = options?.ttlMs ?? 30 * 60 * 1000; // 30 minutes default

		const memory: WorkingMemory = {
			id: generateId("mem"),
			type: "working",
			scope: "session",
			sessionId,
			key,
			value,
			priority: options?.priority ?? 5,
			ttlMs,
			expiresAt: now + ttlMs,
			importance: 0.8,
			decayFactor: 1.0,
			accessCount: 0,
			lastAccessed: now,
			createdAt: now,
			updatedAt: now,
			version: 1,
			source: "observation",
		};

		this.workingMemoryCache.set(memory.id, memory);
		return memory.id;
	}

	/**
	 * Clean expired working memory entries.
	 */
	cleanExpiredWorkingMemory(): number {
		const now = Date.now();
		let cleaned = 0;
		for (const [id, mem] of this.workingMemoryCache) {
			if (mem.expiresAt <= now) {
				this.workingMemoryCache.delete(id);
				cleaned++;
			}
		}
		return cleaned;
	}

	// ── Migration ─────────────────────────────────────────────────────

	/**
	 * Migrate v1 JSONL files to v2 SQLite.
	 * Safe to call multiple times (idempotent).
	 */
	async migrateFromV1(): Promise<MigrationResult> {
		await this.init();

		if (!this.projectStore || !this.globalStore) {
			return {
				projectMigrated: 0,
				globalMigrated: 0,
				skipped: 0,
				errors: ["SQLite stores not initialized"],
				duration: 0,
			};
		}

		return migrateV1ToV2(
			this.workingDirectory,
			this.projectStore,
			this.globalStore,
			this.embeddingProvider ?? undefined,
		);
	}

	// ── Stats ─────────────────────────────────────────────────────────

	async getStats(): Promise<{
		session: number;
		project: number;
		global: number;
		v2?: {
			project: ReturnType<MemoryStore["getStats"]>;
			global: ReturnType<MemoryStore["getStats"]>;
		};
	}> {
		await this.init();

		const session = this.workingMemoryCache.size;

		if (this.projectStore && this.globalStore) {
			const projectStats = this.projectStore.getStats();
			// A shared store is counted once, as project.
			const globalStore = this._distinctGlobalStore();
			const globalStats = globalStore ? globalStore.getStats() : emptyStoreStats();
			return {
				session,
				project: projectStats.total,
				global: globalStats.total,
				v2: { project: projectStats, global: globalStats },
			};
		}

		// V1 fallback
		return {
			session,
			project: readJsonlCount(this.projectJsonlPath),
			global: readJsonlCount(this.globalJsonlPath),
		};
	}

	// ── Lifecycle ─────────────────────────────────────────────────────

	close(): void {
		this._distinctGlobalStore()?.close();
		this.projectStore?.close();
		this.workingMemoryCache.clear();
	}

	// ── Private: V1 Compat ────────────────────────────────────────────

	private _rememberV1(
		fact: string,
		layer: MemoryLayer,
		options?: { tags?: string[]; source?: string },
	): string {
		const id = generateId("mem");
		const now = Date.now();

		// Convert to v2 semantic memory and store
		const scope: MemoryScope = layer === "session" ? "session" : layer;

		if (layer === "session") {
			const wm: WorkingMemory = {
				id,
				type: "working",
				scope: "session",
				sessionId: "default",
				key: fact.slice(0, 40),
				value: fact,
				priority: 5,
				ttlMs: 60 * 60 * 1000,
				expiresAt: now + 60 * 60 * 1000,
				importance: 0.5,
				decayFactor: 1.0,
				accessCount: 0,
				lastAccessed: now,
				createdAt: now,
				updatedAt: now,
				version: 1,
				source: "user_explicit",
			};
			this.workingMemoryCache.set(id, wm);
			return id;
		}

		const memory: SemanticMemory = {
			id,
			type: "semantic",
			scope,
			category: "fact",
			key: fact
				.toLowerCase()
				.replace(/[^a-z0-9\s]/g, "")
				.split(/\s+/)
				.filter((w) => w.length > 2)
				.slice(0, 4)
				.join("-"),
			value: fact,
			confidence: 0.6,
			evidenceCount: 1,
			tags: options?.tags ?? [],
			relatedKeys: [],
			learnedAt: now,
			lastConfirmed: now,
			importance: 0.5,
			decayFactor: 1.0,
			accessCount: 0,
			lastAccessed: now,
			createdAt: now,
			updatedAt: now,
			version: 1,
			source: (options?.source as SourceType) ?? "user_explicit",
		};

		const store = this._getStore(scope);
		if (store) {
			return store.write(memory);
		}

		// Final fallback: JSONL
		const filePath = scope === "global" ? this.globalJsonlPath : this.projectJsonlPath;
		const v1Entry: MemoryEntry = {
			id,
			fact,
			layer,
			tags: options?.tags ?? [],
			createdAt: new Date().toISOString(),
			source: options?.source,
		};
		ensureDir(path.dirname(filePath));
		fs.appendFileSync(filePath, `${JSON.stringify(v1Entry)}\n`, "utf-8");
		return id;
	}

	private async _recallV1(
		query: string,
		limit: number,
		options?: SearchOptions,
	): Promise<RecallResult[]> {
		// Use v2 search if available, then convert to v1 format
		const results = (await this.recall(query, { ...options, limit })) as SearchResult[];

		return results.map((r) => ({
			entry: {
				id: r.memory.id,
				fact: extractFactFromMemory(r.memory),
				layer:
					r.memory.scope === "session"
						? ("session" as MemoryLayer)
						: (r.memory.scope as MemoryLayer),
				tags: "tags" in r.memory ? ((r.memory as { tags?: string[] }).tags ?? []) : [],
				createdAt: new Date(r.memory.createdAt).toISOString(),
				source: r.memory.source,
				...syncedNoteEntry(r.memory, query),
			},
			score: r.score,
		}));
	}

	// ── Private: Memory Building ──────────────────────────────────────

	private _buildMemory(
		content: string,
		type: MemoryType,
		scope: MemoryScope,
		now: number,
		options?: RememberOptions,
	): Memory {
		const base = {
			id: generateId("mem"),
			scope,
			importance: options?.importance ?? 0.5,
			decayFactor: 1.0,
			accessCount: 0,
			lastAccessed: now,
			createdAt: now,
			updatedAt: now,
			version: 1,
			source: options?.source ?? ("user_explicit" as SourceType),
			sourceId: options?.sourceId,
		};

		switch (type) {
			case "core":
				return {
					...base,
					type: "core",
					category: (options?.category as CoreCategory) ?? "documentation",
					key: options?.key ?? generateKeyFromContent(content),
					title: content.slice(0, 80),
					content,
					confidence: options?.confidence ?? 0.7,
					evidenceCount: 1,
					tags: options?.tags ?? [],
				};

			case "episodic":
				return {
					...base,
					type: "episodic",
					content,
					context: "",
					tags: options?.tags ?? [],
					entities: [],
					occurredAt: now,
				};

			case "semantic":
				return {
					...base,
					type: "semantic",
					category: (options?.category as SemanticCategory) ?? "fact",
					key: options?.key ?? generateKeyFromContent(content),
					value: content,
					confidence: options?.confidence ?? 0.6,
					evidenceCount: 1,
					tags: options?.tags ?? [],
					relatedKeys: [],
					learnedAt: now,
					lastConfirmed: now,
				};

			case "procedural":
				return {
					...base,
					type: "procedural",
					name: options?.key ?? generateKeyFromContent(content),
					description: content,
					steps: [],
					preconditions: [],
					successRate: 0.5,
					executionCount: 0,
					tags: options?.tags ?? [],
				};

			case "working":
				return {
					...base,
					type: "working",
					scope: "session" as MemoryScope,
					sessionId: "default",
					key: options?.key ?? content.slice(0, 40),
					value: content,
					priority: 5,
					ttlMs: 30 * 60 * 1000,
					expiresAt: now + 30 * 60 * 1000,
				};

			default:
				// Default to semantic
				return {
					...base,
					type: "semantic",
					category: "fact" as SemanticCategory,
					key: generateKeyFromContent(content),
					value: content,
					confidence: 0.6,
					evidenceCount: 1,
					tags: options?.tags ?? [],
					relatedKeys: [],
					learnedAt: now,
					lastConfirmed: now,
				};
		}
	}

	// ── Private: Context Assembly ─────────────────────────────────────

	private async _assembleContext(options: ContextWindowOptions): Promise<ContextWindow> {
		const startTime = Date.now();
		const budget = options.maxTokens ?? 2000;
		const entries: ContextEntry[] = [];
		let usedTokens = 0;

		// 1. Working memory (15% budget)
		const workingBudget = budget * 0.15;
		for (const wm of this.workingMemoryCache.values()) {
			if (wm.expiresAt <= Date.now()) continue;
			const tokens = estimateTokens(wm.value);
			if (usedTokens + tokens > workingBudget) break;
			entries.push({
				memoryId: wm.id,
				type: "working",
				content: `${wm.key}: ${wm.value}`,
				relevanceScore: 1.0,
				importance: wm.importance,
				source: wm.source,
			});
			usedTokens += tokens;
		}

		// 2. Core knowledge (25% budget)
		const coreBudget = budget * 0.4;
		if (this.projectStore) {
			const coreResults = await this.projectStore.recall(options.query ?? "", {
				types: ["core"],
				limit: 10,
				minImportance: 0.3,
			});
			for (const r of coreResults) {
				const content = extractFactFromMemory(r.memory);
				const tokens = estimateTokens(content);
				if (usedTokens + tokens > coreBudget) break;
				entries.push({
					memoryId: r.memory.id,
					type: r.memory.type,
					content,
					relevanceScore: r.score,
					importance: r.memory.importance,
					source: r.memory.source,
				});
				usedTokens += tokens;
			}
		}

		// 3. Semantic facts (30% budget)
		const semanticBudget = budget * 0.7;
		const semanticResults = await this._searchAcrossStores(options.query ?? "", {
			types: ["semantic"],
			limit: 15,
			minImportance: 0.2,
		});
		for (const r of semanticResults) {
			const content = extractFactFromMemory(r.memory);
			const tokens = estimateTokens(content);
			if (usedTokens + tokens > semanticBudget) break;
			entries.push({
				memoryId: r.memory.id,
				type: r.memory.type,
				content,
				relevanceScore: r.score,
				importance: r.memory.importance,
				source: r.memory.source,
			});
			usedTokens += tokens;
		}

		// 4. Episodic events (remaining budget)
		const episodicResults = await this._searchAcrossStores(options.query ?? "", {
			types: ["episodic"],
			limit: 10,
			minImportance: 0.3,
		});
		for (const r of episodicResults) {
			const content = extractFactFromMemory(r.memory);
			const tokens = estimateTokens(content);
			if (usedTokens + tokens > budget) break;
			entries.push({
				memoryId: r.memory.id,
				type: r.memory.type,
				content,
				relevanceScore: r.score,
				importance: r.memory.importance,
				source: r.memory.source,
			});
			usedTokens += tokens;
		}

		// Format context text
		const text = formatContextText(entries);

		// Compute stats
		const byType: Record<MemoryType, number> = {
			core: 0,
			episodic: 0,
			semantic: 0,
			procedural: 0,
			working: 0,
		};
		for (const e of entries) byType[e.type]++;

		return {
			text,
			memories: entries,
			stats: {
				totalMemories: entries.length,
				byType,
				estimatedTokens: usedTokens,
				searchLatencyMs: Date.now() - startTime,
			},
		};
	}

	/** The global store, or null when it is the same store as the project one. */
	private _distinctGlobalStore(): MemoryStore | null {
		return this.globalStore === this.projectStore ? null : this.globalStore;
	}

	private async _searchAcrossStores(
		query: string,
		options: SearchOptions,
	): Promise<SearchResult[]> {
		const results: SearchResult[] = [];
		if (this.projectStore) {
			results.push(...(await this.projectStore.recall(query, options)));
		}
		const globalStore = this._distinctGlobalStore();
		if (globalStore) {
			results.push(...(await globalStore.recall(query, options)));
		}
		results.sort((a, b) => b.score - a.score);
		return results.slice(0, options.limit ?? 10);
	}

	private _searchWorkingMemory(query: string): SearchResult[] {
		const queryLower = query.toLowerCase();
		const tokens = queryLower.split(/\s+/).filter((t) => t.length > 1);
		const results: SearchResult[] = [];

		for (const wm of this.workingMemoryCache.values()) {
			if (wm.expiresAt <= Date.now()) continue;
			const searchable = `${wm.key} ${wm.value}`.toLowerCase();
			let matches = 0;
			for (const t of tokens) {
				if (searchable.includes(t)) matches++;
			}
			if (matches > 0) {
				results.push({
					memory: wm,
					score: tokens.length > 0 ? matches / tokens.length : 0,
					matchType: "fts",
				});
			}
		}

		return results;
	}

	private _getStore(scope: MemoryScope): MemoryStore | null {
		if (scope === "global") return this.globalStore;
		return this.projectStore;
	}

	// ── V1 Compat Accessors ───────────────────────────────────────────

	getSessionMemories(): MemoryEntry[] {
		return Array.from(this.workingMemoryCache.values()).map((wm) => ({
			id: wm.id,
			fact: wm.value,
			layer: "session" as MemoryLayer,
			tags: [],
			createdAt: new Date(wm.createdAt).toISOString(),
			source: wm.source,
		}));
	}

	getProjectMemories(): MemoryEntry[] {
		// Read from JSONL for v1 compat
		return readJsonlSafe(this.projectJsonlPath);
	}

	getGlobalMemories(): MemoryEntry[] {
		return readJsonlSafe(this.globalJsonlPath);
	}

	// ── Consolidation, Ask, Representations ─────────────────────────────

	/**
	 * Ask a natural-language question against a user's memories.
	 * Returns a synthesized answer from the most relevant memories.
	 */
	async ask(question: string, userId: string): Promise<string> {
		await this.init();
		const results = (await this.recall(question, {
			limit: 10,
			userId,
		})) as SearchResult[];
		if (results.length === 0) return "No relevant memories found.";

		// Build a synthesized answer from top results
		const facts = results
			.slice(0, 5)
			.map((r) => extractFactFromMemory(r.memory))
			.filter(Boolean);

		if (facts.length === 0) return "No relevant memories found.";
		return `Based on ${facts.length} memories:\n${facts.map((f) => `- ${f}`).join("\n")}`;
	}

	/**
	 * Consolidate memories at a given level.
	 * Groups raw memories and returns consolidation candidates.
	 */
	async consolidate(level: ConsolidationLevel): Promise<{
		level: ConsolidationLevel;
		candidateCount: number;
		candidates: Array<{ id: string; content: string; importance: number }>;
	}> {
		await this.init();
		const store = this.projectStore;
		if (!store) return { level, candidateCount: 0, candidates: [] };

		// Find memories at the current consolidation level (or raw by default)
		const sourceLevel =
			level === "daily"
				? "raw"
				: level === "weekly"
					? "daily"
					: level === "monthly"
						? "weekly"
						: level === "archetype"
							? "monthly"
							: "raw";

		const db = store.getDb();
		const rows = db
			.prepare(
				`SELECT id, data, importance FROM memories
         WHERE deleted_at IS NULL
           AND COALESCE(consolidation_level, 'raw') = ?
         ORDER BY importance DESC
         LIMIT 100`,
			)
			.all(sourceLevel) as Array<{
			id: string;
			data: string;
			importance: number;
		}>;

		const candidates = rows.map((row) => {
			const memory = JSON.parse(row.data) as Memory;
			return {
				id: row.id,
				content: extractFactFromMemory(memory),
				importance: row.importance,
			};
		});

		return { level, candidateCount: candidates.length, candidates };
	}

	/**
	 * Generate a peer representation for a user from their memories.
	 * Summarizes preferences, patterns, and key facts.
	 */
	async getRepresentation(userId: string): Promise<PeerRepresentation> {
		await this.init();
		const memories: Memory[] = [];

		if (this.projectStore) {
			memories.push(...this.projectStore.searchByUser(userId, { limit: 50 }));
		}
		const globalStore = this._distinctGlobalStore();
		if (globalStore) {
			memories.push(...globalStore.searchByUser(userId, { limit: 50 }));
		}

		// Extract preferences from semantic memories
		const preferences: Array<{
			key: string;
			value: string;
			confidence: number;
		}> = [];
		const patterns: string[] = [];

		for (const mem of memories) {
			if (mem.type === "semantic" && mem.category === "preference") {
				preferences.push({
					key: mem.key,
					value: mem.value,
					confidence: mem.confidence,
				});
			}
			if (mem.type === "semantic" && mem.category === "pattern") {
				patterns.push(mem.value);
			}
		}

		const summary =
			preferences.length > 0
				? `User has ${preferences.length} known preferences and ${patterns.length} behavioral patterns across ${memories.length} memories.`
				: `User has ${memories.length} memories stored. No explicit preferences extracted yet.`;

		return {
			userId,
			summary,
			preferences,
			patterns,
			memoryCount: memories.length,
			generatedAt: Date.now(),
		};
	}

	/**
	 * Soft unlearn a memory - decay confidence instead of hard delete.
	 * With soft=true (default), halves importance. With soft=false, delegates to forget().
	 */
	async unlearn(id: string, options?: { soft?: boolean }): Promise<void> {
		await this.init();
		const useSoft = options?.soft !== false;

		if (!useSoft) {
			await this.forget(id, "unlearned");
			return;
		}

		// Try soft unlearn on both stores
		if (this.projectStore) {
			const db = this.projectStore.getDb();
			if (softUnlearn(db, id)) return;
		}
		if (this.globalStore) {
			const db = this.globalStore.getDb();
			if (softUnlearn(db, id)) return;
		}
	}

	/**
	 * Semantic learning with evidence tracking.
	 * If a memory with the same key+userId already exists, boosts evidence instead of duplicating.
	 */
	async learn(
		key: string,
		value: string,
		category: string,
		options?: { userId?: string; confidence?: number },
	): Promise<{ id: string; action: "created" | "boosted" }> {
		await this.init();
		const store = this.projectStore;
		if (!store) {
			// Fallback to remember
			const id = await this.remember(`${key}: ${value}`, "semantic", {
				key,
				category: category as SemanticCategory,
				confidence: options?.confidence,
			});
			return { id, action: "created" };
		}

		// Check for existing memory with same key+userId
		const db = store.getDb();
		const userId = options?.userId ?? this.userId;
		let existing: { id: string } | null = null;

		if (userId) {
			existing = db
				.prepare(
					`SELECT id FROM memories
           WHERE deleted_at IS NULL
             AND json_extract(data, '$.key') = ?
             AND json_extract(data, '$.userId') = ?
           LIMIT 1`,
				)
				.get(key, userId) as { id: string } | null;
		} else {
			existing = db
				.prepare(
					`SELECT id FROM memories
           WHERE deleted_at IS NULL
             AND json_extract(data, '$.key') = ?
             AND json_extract(data, '$.userId') IS NULL
           LIMIT 1`,
				)
				.get(key) as { id: string } | null;
		}

		if (existing) {
			boostEvidence(db, existing.id);
			return { id: existing.id, action: "boosted" };
		}

		// Create new semantic memory
		const id = await this.remember(`${key}: ${value}`, "semantic", {
			key,
			category: category as SemanticCategory,
			confidence: options?.confidence ?? 0.7,
			scope: "project",
		});
		return { id, action: "created" };
	}

	// ── Knowledge Graph ──────────────────────────────────────────────────

	/**
	 * Get the knowledge graph (lazy-initialized from project store).
	 */
	async getGraph(): Promise<KnowledgeGraph> {
		if (this.graph) return this.graph;
		await this.init();
		if (!this.projectStore) throw new Error("projectStore not initialised");
		this.graph = new KnowledgeGraph(this.projectStore.db);
		return this.graph;
	}

	// ── Ingestion Pipeline ───────────────────────────────────────────────

	/**
	 * Ingest a tool result — extracts entities, relationships, and stores them.
	 * Called from the agent loop after each tool execution.
	 */
	async ingestToolResult(
		toolName: string,
		args: Record<string, unknown>,
		result: unknown,
	): Promise<ExtractionResult | null> {
		try {
			const extraction = extractFromToolResult(toolName, args, String(result ?? ""));
			if (!extraction || extraction.entities.length === 0) {
				return null;
			}
			await this.applyExtraction(extraction);
			return extraction;
		} catch {
			return null;
		}
	}

	/**
	 * Ingest a user message — extracts preferences and entities.
	 * Called from the agent loop when user sends a message.
	 */
	async ingestUserMessage(message: string): Promise<ExtractionResult | null> {
		try {
			const extraction = extractPreferencesFromMessage(message);
			if (!extraction || extraction.entities.length === 0) {
				return null;
			}
			await this.applyExtraction(extraction);
			return extraction;
		} catch {
			return null;
		}
	}

	/**
	 * Apply an extraction result — add entities and relationships to graph.
	 */
	private async applyExtraction(extraction: ExtractionResult): Promise<void> {
		const graph = await this.getGraph();

		// Add entities to knowledge graph, track name→id mapping
		const nameToId = new Map<string, string>();
		for (const entity of extraction.entities) {
			const id = graph.addEntity(entity.type, entity.name, {
				description: entity.description,
				metadata: entity.metadata,
			});
			nameToId.set(entity.name, id);
		}

		// Add relationships (resolve names to entity IDs)
		for (const rel of extraction.relationships) {
			const fromId = nameToId.get(rel.fromName);
			const toId = nameToId.get(rel.toName);
			if (fromId && toId) {
				graph.addRelationship(fromId, toId, rel.type, rel.metadata);
			}
		}
	}
}

// ── Singleton ─────────────────────────────────────────────────────────

// One manager per working directory, not per process (#3140). A single
// instance used to take the first caller's directory for good, so a second
// agent in the process (a sub-agent, a Table session, another tab) read and
// wrote the first agent's project memory.
const _instances = new Map<string, MemoryManager>();

export function getMemoryManager(workingDirectory?: string): MemoryManager {
	const key = path.resolve(workingDirectory || process.cwd());
	let manager = _instances.get(key);
	if (!manager) {
		manager = new MemoryManager(key);
		_instances.set(key, manager);
	}
	return manager;
}

/** Alias for v2 consumers */
export const getMemoryManagerV2 = getMemoryManager;

export function resetMemoryManager(): void {
	for (const manager of _instances.values()) manager.close();
	_instances.clear();
}

// ── V1 Compat: extractAutoMemories ──────────────────────────────────

/**
 * Analyze a tool call result and extract facts worth remembering.
 * V1 compat — kept for backwards compatibility with agent.ts integration.
 */
export function extractAutoMemories(
	toolName: string,
	args: Record<string, unknown>,
	result: string,
): { fact: string; layer: MemoryLayer }[] {
	const facts: { fact: string; layer: MemoryLayer }[] = [];
	// read_file numbers its rows (#3375); parse the file text, not the gutter.
	const fileText = toolName === "read_file" ? stripReadFileGutter(result) : result;

	if (toolName === "read_file" && String(args.path || "").endsWith("package.json")) {
		try {
			const pkg = JSON.parse(fileText);
			if (pkg.name) facts.push({ fact: `Project name: ${pkg.name}`, layer: "project" });
			if (pkg.description)
				facts.push({
					fact: `Project description: ${pkg.description}`,
					layer: "project",
				});

			const deps = { ...pkg.dependencies, ...pkg.devDependencies };
			const significant = Object.keys(deps).filter((d) =>
				[
					"react",
					"vue",
					"svelte",
					"next",
					"nuxt",
					"express",
					"fastify",
					"hono",
					"bun",
					"typescript",
					"tailwindcss",
					"prisma",
					"drizzle",
					"supabase",
				].includes(d),
			);
			if (significant.length > 0) {
				facts.push({
					fact: `Tech stack includes: ${significant.join(", ")}`,
					layer: "project",
				});
			}
		} catch {
			// skip
		}
	}

	if (toolName === "read_file" && String(args.path || "").includes("tsconfig")) {
		facts.push({
			fact: `Project uses TypeScript (found ${args.path})`,
			layer: "project",
		});
	}

	if (toolName === "read_file" && /dockerfile|docker-compose/i.test(String(args.path || ""))) {
		facts.push({
			fact: `Project uses Docker (found ${args.path})`,
			layer: "project",
		});
	}

	if (toolName === "run_command") {
		const cmd = String(args.command || "");
		if (cmd.includes("node --version") || cmd.includes("bun --version")) {
			facts.push({
				fact: `Runtime version: ${result.trim()}`,
				layer: "project",
			});
		}
		if (cmd.includes("test") && result.includes("pass")) {
			facts.push({
				fact: `Tests are passing (ran: ${cmd.slice(0, 60)})`,
				layer: "session",
			});
		}
	}

	if (toolName === "read_file" && /readme/i.test(String(args.path || ""))) {
		const lines = fileText
			.split("\n")
			.filter((l) => l.trim() && !l.startsWith("#") && l.length > 20);
		if (lines.length > 0) {
			facts.push({
				fact: `Project purpose: ${lines[0].trim().slice(0, 200)}`,
				layer: "project",
			});
		}
	}

	return facts;
}

/**
 * The file text inside a read_file result (#3375). read_file prints each line
 * as `cat -n` does (number, tab, text) and may add a note after the last row;
 * keep the numbered rows' text and drop everything else. A result whose first
 * line has no gutter is taken to be raw file text and returned unchanged.
 */
function stripReadFileGutter(result: string): string {
	// `cat -n` rows, or `N#hash` rows with EIGHT_EDIT_FORMAT=hashline (#3472).
	const gutter = /^ *\d+(?:#[a-z2-7]{4})?\t/;
	const rows = result.split("\n");
	if (!gutter.test(rows[0] ?? "")) return result;
	return rows
		.filter((row) => gutter.test(row))
		.map((row) => row.replace(gutter, ""))
		.join("\n");
}

// ── Helpers ───────────────────────────────────────────────────────────

function ensureDir(dirPath: string): void {
	if (!fs.existsSync(dirPath)) {
		fs.mkdirSync(dirPath, { recursive: true });
	}
}

function generateKeyFromContent(content: string): string {
	return content
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, "")
		.split(/\s+/)
		.filter((w) => w.length > 2)
		.slice(0, 4)
		.join("-");
}

function extractFactFromMemory(memory: Memory): string {
	switch (memory.type) {
		case "core":
			return memory.summary ?? memory.content;
		case "episodic":
			return memory.summary ?? memory.content;
		case "semantic":
			return memory.value;
		case "procedural":
			return `${memory.name}: ${memory.description}`;
		case "working":
			return `${memory.key}: ${memory.value}`;
		default:
			return "";
	}
}

function formatContextText(entries: ContextEntry[]): string {
	if (entries.length === 0) return "";

	const sections: string[] = ["[Memory Context]"];

	const working = entries.filter((e) => e.type === "working");
	const core = entries.filter((e) => e.type === "core");
	const semantic = entries.filter((e) => e.type === "semantic");
	const episodic = entries.filter((e) => e.type === "episodic");
	const procedural = entries.filter((e) => e.type === "procedural");

	if (working.length > 0) {
		sections.push("\n## Active Context");
		for (const e of working) sections.push(`- ${e.content}`);
	}

	if (core.length > 0) {
		sections.push("\n## Project Knowledge");
		for (const e of core) sections.push(`- ${e.content}`);
	}

	if (semantic.length > 0) {
		sections.push("\n## Known Facts");
		for (const e of semantic) sections.push(`- ${e.content}`);
	}

	if (episodic.length > 0) {
		sections.push("\n## Recent Events");
		for (const e of episodic) sections.push(`- ${e.content}`);
	}

	if (procedural.length > 0) {
		sections.push("\n## Procedures");
		for (const e of procedural) sections.push(`- ${e.content}`);
	}

	return sections.join("\n");
}

function readJsonlSafe(filePath: string): MemoryEntry[] {
	if (!fs.existsSync(filePath)) return [];
	try {
		return fs
			.readFileSync(filePath, "utf-8")
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				try {
					return JSON.parse(line) as MemoryEntry;
				} catch {
					return null;
				}
			})
			.filter((e): e is MemoryEntry => e !== null);
	} catch {
		return [];
	}
}

function readJsonlCount(filePath: string): number {
	if (!fs.existsSync(filePath)) return 0;
	try {
		return fs.readFileSync(filePath, "utf-8").split("\n").filter(Boolean).length;
	} catch {
		return 0;
	}
}

/** Stats for a store that holds nothing, used when global shares the project store. */
function emptyStoreStats(): ReturnType<MemoryStore["getStats"]> {
	return {
		total: 0,
		byType: { core: 0, episodic: 0, semantic: 0, procedural: 0, working: 0 },
		byScope: { session: 0, project: 0, global: 0 },
		entities: 0,
		relationships: 0,
		embeddingsCount: 0,
	};
}

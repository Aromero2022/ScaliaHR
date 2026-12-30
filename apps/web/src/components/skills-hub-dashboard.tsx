"use client";

import { createContext, useContext, useState, useTransition } from "react";
import { clsx } from "clsx";
import {
  updateSelfAssessment,
  setManagerAssessment,
} from "@/app/(protected)/skills-hub/actions";
import { messages } from "@/lib/i18n/es-MX";
import { LoadError } from "@/components/ui/load-error";
import { ConfirmedIcon, ExpandIcon } from "@/components/ui/icons";

const t = messages.skillsHub;

interface OntologySkill {
  id: string;
  code: string;
  name: string;
  description: string | null;
  category: string;
  is_active: boolean;
}

interface MySkill {
  skill_id: string;
  self_assessed_level: number;
  manager_assessed_level: number | null;
  skill_name: string;
  skill_code: string;
  skill_category: string;
}

interface RoleSkill {
  skill_id: string;
  required_level: number;
  skill_name: string;
  skill_code: string;
  skill_category: string;
}

interface TeamMemberSkill {
  skill_id: string;
  skill_name: string;
  skill_category: string;
  self_assessed_level: number;
  manager_assessed_level: number | null;
}

interface TeamMember {
  user_id: string;
  full_name: string;
  skills: TeamMemberSkill[];
}

interface Props {
  ontology: OntologySkill[];
  mySkills: MySkill[];
  roleSkills: RoleSkill[];
  teamMembers?: TeamMember[];
  isManager?: boolean;
  /** D45: the request id message of each tab whose data could not be read; that tab shows it. */
  errors?: { radar?: string | null; catalog?: string | null; team?: string | null };
  /** D65 (PR 4b): the skill categories' labels by code, from the skill_category picklist. */
  categoryLabels?: Record<string, string>;
}

const CATEGORY_CONFIG: Record<string, { label: string; color: string; bg: string }> = {
  technical: { label: t.categories.technical, color: "text-category-1-fg", bg: "bg-category-1-subtle border-category-1-line" },
  soft: { label: t.categories.soft, color: "text-category-2-fg", bg: "bg-category-2-subtle border-category-2-line" },
  language: { label: t.categories.language, color: "text-category-3-fg", bg: "bg-category-3-subtle border-category-3-line" },
};

// D65 (PR 4b): the categories are the skill_category picklist; their labels are the tenant's (the page reads them),
// with the colours still keyed by the three locked codes. A code with no label shows as it is.
const CategoryLabels = createContext<Record<string, string>>({});
function useCategoryLabel(): (code: string) => string {
  const labels = useContext(CategoryLabels);
  return (code) => labels[code] ?? CATEGORY_CONFIG[code]?.label ?? code;
}


type TabKey = "radar" | "catalog" | "team";

export default function SkillsHubDashboard({
  ontology,
  mySkills: initialMySkills,
  roleSkills,
  teamMembers = [],
  isManager = false,
  errors = {},
  categoryLabels = {},
}: Props) {
  const [activeTab, setActiveTab] = useState<TabKey>("radar");
  // D59 (PR 7): a saved self-assessment goes into this state (the action renders the page again no more), so the
  // radar, the catalog and the stats show it at once. A new payload from the server starts afresh.
  const [mySkills, setMySkills] = useState(initialMySkills);
  const [base, setBase] = useState(initialMySkills);
  if (initialMySkills !== base) {
    setBase(initialMySkills);
    setMySkills(initialMySkills);
  }
  const selfAssessed = (skillId: string, level: number) =>
    setMySkills((before) => {
      if (before.some((s) => s.skill_id === skillId)) {
        return before.map((s) => (s.skill_id === skillId ? { ...s, self_assessed_level: level } : s));
      }
      // Each level is chosen on a skill of the role or of the catalog; one that is in neither is not made up with empty names.
      const fromRole = roleSkills.find((rs) => rs.skill_id === skillId);
      const fromOntology = ontology.find((o) => o.id === skillId);
      const known = fromRole
        ? { skill_name: fromRole.skill_name, skill_code: fromRole.skill_code, skill_category: fromRole.skill_category }
        : fromOntology
          ? { skill_name: fromOntology.name, skill_code: fromOntology.code, skill_category: fromOntology.category }
          : null;
      if (!known) return before;
      return [...before, { skill_id: skillId, self_assessed_level: level, manager_assessed_level: null, ...known }];
    });

  const assessedCount = mySkills.length;
  const gapCount = roleSkills.filter(
    (rs) => {
      const mine = mySkills.find((ms) => ms.skill_id === rs.skill_id);
      return !mine || mine.self_assessed_level < rs.required_level;
    }
  ).length;
  const avgLevel =
    assessedCount > 0
      ? (mySkills.reduce((sum, s) => sum + s.self_assessed_level, 0) / assessedCount).toFixed(1)
      : "—";

  const tabs: { key: TabKey; label: string }[] = [
    { key: "radar", label: t.tabs.radar },
    { key: "catalog", label: t.tabs.catalog },
  ];
  if (isManager) {
    tabs.push({ key: "team", label: t.tabs.team });
  }

  return (
    <CategoryLabels.Provider value={categoryLabels}>
    <div className="space-y-section">
      {/* Stats: each one only when the data it counts was read (D45). */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-4">
        {!errors.radar && (
          <>
            <StatTile label={t.stats.assessed} value={assessedCount} />
            <StatTile label={t.stats.gaps} value={gapCount} accent="amber" />
            <StatTile label={t.stats.average} value={avgLevel} accent="indigo" />
          </>
        )}
        {isManager && !errors.team && (
          <StatTile label={t.stats.directReports} value={teamMembers.length} accent="emerald" />
        )}
      </div>

      {/* Tabs. They wrap when a larger font size leaves no room for all of them at 360 px (PR 7h-2). */}
      <div className="flex flex-wrap gap-1 rounded-lg bg-surface-muted p-1">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            onClick={() => setActiveTab(tab.key)}
            className={clsx(
              "min-h-11 flex-1 rounded-md px-3 py-2 text-sm font-medium transition sm:px-4",
              activeTab === tab.key
                ? "bg-accent text-on-accent shadow-sm"
                : "text-fg-muted hover:text-fg"
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === "radar" ? (
        errors.radar ? <LoadError message={errors.radar} /> : <SkillRadar mySkills={mySkills} roleSkills={roleSkills} onSaved={selfAssessed} />
      ) : activeTab === "team" ? (
        errors.team ? <LoadError message={errors.team} /> : <TeamView members={teamMembers} />
      ) : errors.catalog ? (
        <LoadError message={errors.catalog} />
      ) : (
        <SkillCatalog ontology={ontology} mySkills={mySkills} onSaved={selfAssessed} />
      )}
    </div>
    </CategoryLabels.Provider>
  );
}

/* ─── Stat Tile ──────────────────────────────────────────────────── */

function StatTile({
  label,
  value,
  accent = "slate",
}: {
  label: string;
  value: string | number;
  accent?: string;
}) {
  const ring =
    accent === "amber"
      ? "border-warning-line"
      : accent === "indigo"
        ? "border-accent-line"
        : accent === "emerald"
          ? "border-success-line"
          : "border-line";
  return (
    <div data-glass-card className={clsx("rounded-xl border bg-surface p-4", ring)}>
      <p className="text-xs font-medium uppercase tracking-wider text-fg-subtle">{label}</p>
      <p className="mt-1 text-2xl font-bold text-fg">{value}</p>
    </div>
  );
}

/* ─── Skill Radar / Comparison ───────────────────────────────────── */

function SkillRadar({
  mySkills,
  roleSkills,
  onSaved,
}: {
  mySkills: MySkill[];
  roleSkills: RoleSkill[];
  onSaved: (skillId: string, level: number) => void;
}) {
  const categoryLabel = useCategoryLabel();
  const [editingSkill, setEditingSkill] = useState<string | null>(null);

  const merged = roleSkills.map((rs) => {
    const mine = mySkills.find((ms) => ms.skill_id === rs.skill_id);
    return {
      skill_id: rs.skill_id,
      skill_name: rs.skill_name,
      skill_category: rs.skill_category,
      required_level: rs.required_level,
      self_level: mine?.self_assessed_level ?? 0,
      manager_level: mine?.manager_assessed_level ?? null,
      has_assessment: !!mine,
    };
  });

  const unmatched = mySkills.filter(
    (ms) => !roleSkills.some((rs) => rs.skill_id === ms.skill_id)
  );

  if (roleSkills.length === 0) {
    return (
      <div data-glass-card className="rounded-xl border border-line bg-surface p-8 text-center">
        <p className="text-fg-muted">{t.noRoleSkills}</p>
        <p className="mt-2 text-sm text-fg-subtle">{t.noRoleSkillsHint}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Visual radar bars */}
      <div data-glass-card className="rounded-xl border border-line bg-surface p-card">
        <h2 className="mb-4 text-sm font-semibold uppercase tracking-wider text-fg-muted">
          {t.profileVsRole}
        </h2>
        <div className="space-y-3">
          {merged.map((item) => {
            const gap = item.required_level - item.self_level;
            const isGap = gap > 0;
            return (
              <div key={item.skill_id} className="group">
                <div className="mb-1 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-fg">{item.skill_name}</span>
                    {item.manager_level !== null && (
                      <span className="inline-flex items-center text-xs text-success-fg">
                        <ConfirmedIcon className="mr-1 h-3 w-3" />
                        {t.managerAssessed}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-3 text-xs">
                    {isGap && (
                      <span className="text-warning-fg">{t.gap(gap)}</span>
                    )}
                    <button
                      onClick={() =>
                        setEditingSkill(
                          editingSkill === item.skill_id ? null : item.skill_id
                        )
                      }
                      className="text-accent-fg opacity-0 transition group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      {t.assess}
                    </button>
                  </div>
                </div>
                {/* Double bar; its labels sit under it, never on the fills (D44, WCAG 1.4.3) */}
                <div aria-hidden="true" className="relative h-2.5 overflow-hidden rounded-full bg-surface-raised">
                  {/* Required level background */}
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-surface-strong"
                    style={{ width: `${(item.required_level / 5) * 100}%` }}
                  />
                  {/* Self assessed level foreground */}
                  <div
                    className={clsx(
                      "absolute inset-y-0 left-0 rounded-full transition-all",
                      isGap ? "bg-warning" : "bg-success"
                    )}
                    style={{ width: `${(item.self_level / 5) * 100}%` }}
                  />
                </div>
                <div className="mt-1 flex items-center justify-between text-xs font-medium">
                  <span className="text-fg">{t.yourLevelOf(item.self_level)}</span>
                  <span className="text-fg-muted">{t.requiredOf(item.required_level)}</span>
                </div>
                {editingSkill === item.skill_id && (
                  <LevelSelector
                    skillId={item.skill_id}
                    currentLevel={item.self_level}
                    onSaved={(level) => onSaved(item.skill_id, level)}
                    onDone={() => setEditingSkill(null)}
                  />
                )}
              </div>
            );
          })}
        </div>
        <div className="mt-4 flex items-center gap-4 text-xs text-fg-subtle">
          <span className="flex items-center gap-1">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-success" /> {t.legend.yours}
          </span>
          <span className="flex items-center gap-1">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-warning" /> {t.legend.gap}
          </span>
          <span className="flex items-center gap-1">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-surface-strong" /> {t.legend.required}
          </span>
        </div>
      </div>

      {/* Skills not required by role but self-assessed */}
      {unmatched.length > 0 && (
        <div data-glass-card className="rounded-xl border border-line bg-surface p-card">
          <h2 className="mb-4 text-sm font-semibold uppercase tracking-wider text-fg-muted">
            {t.additional}
          </h2>
          {/* Columns with a rem minimum and names that wrap (D44): a long skill name scrolled the page at 200 % (D46). */}
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-3">
            {unmatched.map((ms) => (
              <div
                key={ms.skill_id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface-muted px-4 py-3"
              >
                <div className="min-w-0 wrap-anywhere">
                  <span className="text-sm font-medium text-fg">{ms.skill_name}</span>
                  <span
                    className={clsx(
                      "ml-2 text-xs",
                      CATEGORY_CONFIG[ms.skill_category]?.color ?? "text-fg-muted"
                    )}
                  >
                    {categoryLabel(ms.skill_category)}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  {/* An empty mark is an outline: with «Intenso» it is as light or dark as a filled one (WCAG 1.4.1). */}
                  {Array.from({ length: 5 }).map((_, i) => (
                    <span
                      key={i}
                      className={clsx(
                        "h-2 w-2 rounded-full",
                        i < ms.self_assessed_level ? "bg-accent" : "border border-surface-strong"
                      )}
                    />
                  ))}
                  <span className="ml-1 text-xs text-fg-muted">{ms.self_assessed_level}/5</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── Level Selector ─────────────────────────────────────────────── */

function LevelSelector({
  skillId,
  currentLevel,
  onSaved,
  onDone,
}: {
  skillId: string;
  currentLevel: number;
  /** The level saved: the dashboard shows it at once (D59, PR 7). */
  onSaved: (level: number) => void;
  onDone: () => void;
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function handleSelect(level: number) {
    setError(null);
    startTransition(async () => {
      const result = await updateSelfAssessment({ skillId, level });
      if ("error" in result) {
        setError(result.error);
      } else {
        onSaved(level);
        onDone();
      }
    });
  }

  return (
    <div className="mt-2 flex items-center gap-2 rounded-lg bg-surface-raised p-3">
      <span className="text-xs text-fg-muted">{t.selfAssessment}</span>
      {[1, 2, 3, 4, 5].map((level) => (
        <button
          key={level}
          disabled={pending}
          onClick={() => handleSelect(level)}
          className={clsx(
            "flex h-8 w-8 items-center justify-center rounded-lg text-sm font-medium transition",
            level === currentLevel
              ? "bg-accent text-on-accent"
              : "bg-surface-raised text-fg-muted hover:bg-surface-hover"
          )}
        >
          {level}
        </button>
      ))}
      <button
        onClick={onDone}
        className="ml-auto text-xs text-fg-subtle hover:text-fg"
      >
        {messages.common.cancel}
      </button>
      {error && <span role="alert" className="text-xs text-danger-fg">{error}</span>}
    </div>
  );
}

/* ─── Skill Catalog ──────────────────────────────────────────────── */

function SkillCatalog({
  ontology,
  mySkills,
  onSaved,
}: {
  ontology: OntologySkill[];
  mySkills: MySkill[];
  onSaved: (skillId: string, level: number) => void;
}) {
  const categoryLabel = useCategoryLabel();
  const [filter, setFilter] = useState<string>("ALL");
  const [search, setSearch] = useState("");

  const categories = Array.from(new Set(ontology.map((s) => s.category)));

  const filtered = ontology.filter((s) => {
    if (filter !== "ALL" && s.category !== filter) return false;
    if (search && !s.name.toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  });

  const grouped = filtered.reduce<Record<string, OntologySkill[]>>((acc, s) => {
    const cat = s.category;
    if (!acc[cat]) acc[cat] = [];
    acc[cat].push(s);
    return acc;
  }, {});

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div data-glass-strip className="flex flex-wrap items-center gap-3">
        <label className="flex flex-col gap-2 text-sm font-medium text-fg">
          {t.search}
          <input
            type="search"
            placeholder={t.searchPlaceholder}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="rounded-lg border border-control bg-surface-raised px-3 py-2 text-sm font-normal text-fg placeholder:text-fg-subtle outline-none focus:border-focus"
          />
        </label>
        <div className="flex flex-wrap gap-1">
          <button
            onClick={() => setFilter("ALL")}
            className={clsx(
              "rounded-md px-3 py-1 text-xs font-medium transition",
              filter === "ALL"
                ? "bg-accent text-on-accent"
                : "bg-surface-raised text-fg-muted hover:text-fg"
            )}
          >
            {t.all}
          </button>
          {categories.map((cat) => (
            <button
              key={cat}
              onClick={() => setFilter(cat)}
              className={clsx(
                "rounded-md px-3 py-1 text-xs font-medium transition",
                filter === cat
                  ? "bg-accent text-on-accent"
                  : "bg-surface-raised text-fg-muted hover:text-fg"
              )}
            >
              {categoryLabel(cat)}
            </button>
          ))}
        </div>
      </div>

      {/* Grouped Skills */}
      {Object.entries(grouped).map(([cat, skills]) => (
        <div key={cat}>
          <h2
            data-glass-strip
            className={clsx(
              "mb-3 text-sm font-semibold uppercase tracking-wider",
              CATEGORY_CONFIG[cat]?.color ?? "text-fg-muted"
            )}
          >
            {categoryLabel(cat)} ({skills.length})
          </h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {skills.map((skill) => {
              const mine = mySkills.find((ms) => ms.skill_id === skill.id);
              return (
                <SkillCard key={skill.id} skill={skill} myLevel={mine?.self_assessed_level} onSaved={(level) => onSaved(skill.id, level)} />
              );
            })}
          </div>
        </div>
      ))}

      {filtered.length === 0 && (
        <div data-glass-card className="rounded-xl border border-line bg-surface p-8 text-center">
          <p className="text-fg-muted">{t.noResults}</p>
        </div>
      )}
    </div>
  );
}

/* ─── Skill Card (Catalog) ───────────────────────────────────────── */

function SkillCard({
  skill,
  myLevel,
  onSaved,
}: {
  skill: OntologySkill;
  myLevel?: number;
  onSaved: (level: number) => void;
}) {
  const categoryLabel = useCategoryLabel();
  const [showAssess, setShowAssess] = useState(false);
  const catConf = CATEGORY_CONFIG[skill.category];

  return (
    <div
      // PR 7f-3: a skill of a known category keeps its category's solid color; one without is a card as any other.
      data-glass-card={catConf ? undefined : ""}
      className={clsx(
        "rounded-xl border p-4 transition hover:border-control",
        catConf?.bg ?? "bg-surface border-line"
      )}
    >
      <div className="flex items-start justify-between">
        <div>
          <h3 className="text-sm font-semibold text-fg">{skill.name}</h3>
          <span className={clsx("text-xs", catConf?.color ?? "text-fg-muted")}>
            {categoryLabel(skill.category)}
          </span>
        </div>
        {myLevel !== undefined && (
          <div className="flex items-center gap-0.5">
            {Array.from({ length: 5 }).map((_, i) => (
              <span
                key={i}
                className={clsx(
                  "h-1.5 w-1.5 rounded-full",
                  i < myLevel ? "bg-accent" : "border border-surface-strong"
                )}
              />
            ))}
          </div>
        )}
      </div>
      {skill.description && (
        <p className="mt-2 text-xs leading-relaxed text-fg-muted">{skill.description}</p>
      )}
      <div className="mt-3 flex items-center justify-between">
        {myLevel !== undefined ? (
          <span className="text-xs text-fg-subtle">{t.yourLevel(myLevel)}</span>
        ) : (
          <span className="text-xs text-fg-subtle">{t.notAssessed}</span>
        )}
        <button
          onClick={() => setShowAssess(!showAssess)}
          className="text-xs text-accent-fg hover:text-fg"
        >
          {showAssess ? messages.common.close : t.assess}
        </button>
      </div>
      {showAssess && (
        <LevelSelector
          skillId={skill.id}
          currentLevel={myLevel ?? 0}
          onSaved={onSaved}
          onDone={() => setShowAssess(false)}
        />
      )}
    </div>
  );
}

/* ─── Team View (Manager) ───────────────────────────────────────── */

function TeamView({ members }: { members: TeamMember[] }) {
  const [expandedMember, setExpandedMember] = useState<string | null>(null);

  if (members.length === 0) {
    return (
      <div data-glass-card className="rounded-xl border border-line bg-surface p-8 text-center">
        <p className="text-fg-muted">{t.noReports}</p>
        <p className="mt-2 text-sm text-fg-subtle">{t.noReportsHint}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {members.map((member) => {
        const isExpanded = expandedMember === member.user_id;
        const skillCount = member.skills.length;
        const avgLevel =
          skillCount > 0
            ? (
                member.skills.reduce((s, sk) => s + sk.self_assessed_level, 0) /
                skillCount
              ).toFixed(1)
            : "—";
        const assessedByManager = member.skills.filter(
          (sk) => sk.manager_assessed_level !== null
        ).length;

        return (
          <div
            key={member.user_id}
            data-glass-card className="rounded-xl border border-line bg-surface overflow-hidden"
          >
            <button
              onClick={() =>
                setExpandedMember(isExpanded ? null : member.user_id)
              }
              aria-expanded={isExpanded}
              className="flex w-full items-center justify-between p-4 text-left transition hover:bg-surface-hover"
            >
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-accent-subtle text-sm font-semibold text-accent-fg">
                  {member.full_name
                    .split(" ")
                    .map((n) => n[0])
                    .join("")
                    .slice(0, 2)
                    .toUpperCase()}
                </div>
                <div>
                  <p className="text-sm font-medium text-fg">
                    {member.full_name}
                  </p>
                  <p className="text-xs text-fg-subtle">{t.memberSummary(skillCount, avgLevel, assessedByManager)}</p>
                </div>
              </div>
              <ExpandIcon className={clsx("h-4 w-4 shrink-0 text-fg-muted transition", isExpanded && "rotate-180")} />
            </button>

            {isExpanded && (
              <div className="border-t border-line p-4">
                {member.skills.length === 0 ? (
                  <p className="text-sm text-fg-subtle">{t.memberNoSkills}</p>
                ) : (
                  <div className="space-y-3">
                    {member.skills.map((skill) => (
                      <TeamSkillRow
                        key={skill.skill_id}
                        userId={member.user_id}
                        skill={skill}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ─── Team Skill Row ────────────────────────────────────────────── */

function TeamSkillRow({
  userId,
  skill,
}: {
  userId: string;
  skill: TeamMemberSkill;
}) {
  const categoryLabel = useCategoryLabel();
  const [showAssess, setShowAssess] = useState(false);
  // D59 (PR 7): the manager's saved level shows at once; the action renders the page again no more. A new payload
  // from the server says again what it is.
  const [managerLevel, setManagerLevel] = useState(skill.manager_assessed_level);
  const [serverLevel, setServerLevel] = useState(skill.manager_assessed_level);
  if (skill.manager_assessed_level !== serverLevel) {
    setServerLevel(skill.manager_assessed_level);
    setManagerLevel(skill.manager_assessed_level);
  }
  const catConf = CATEGORY_CONFIG[skill.skill_category];

  return (
    <div className="rounded-lg border border-line bg-surface-muted p-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-fg">
            {skill.skill_name}
          </span>
          <span className={clsx("text-xs", catConf?.color ?? "text-fg-muted")}>
            {categoryLabel(skill.skill_category)}
          </span>
        </div>
        <button
          onClick={() => setShowAssess(!showAssess)}
          className="text-xs text-success-fg hover:text-fg"
        >
          {showAssess ? messages.common.close : t.assess}
        </button>
      </div>
      <div className="mt-2 flex items-center gap-4">
        <div className="flex items-center gap-2">
          <span className="text-xs text-fg-subtle">{t.self}</span>
          <div className="flex items-center gap-0.5">
            {Array.from({ length: 5 }).map((_, i) => (
              <span
                key={i}
                className={clsx(
                  "h-2 w-2 rounded-full",
                  i < skill.self_assessed_level
                    ? "bg-accent"
                    : "border border-surface-strong"
                )}
              />
            ))}
          </div>
          <span className="text-xs text-fg-muted">
            {skill.self_assessed_level}/5
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-fg-subtle">{t.manager}</span>
          {managerLevel !== null ? (
            <>
              <div className="flex items-center gap-0.5">
                {Array.from({ length: 5 }).map((_, i) => (
                  <span
                    key={i}
                    className={clsx(
                      "h-2 w-2 rounded-full",
                      i < (managerLevel ?? 0)
                        ? "bg-success"
                        : "border border-surface-strong"
                    )}
                  />
                ))}
              </div>
              <span className="text-xs text-success-fg">
                {managerLevel}/5
              </span>
            </>
          ) : (
            <span className="text-xs text-fg-subtle">{t.notAssessed}</span>
          )}
        </div>
      </div>
      {showAssess && (
        <ManagerLevelSelector
          userId={userId}
          skillId={skill.skill_id}
          currentLevel={managerLevel ?? 0}
          onSaved={setManagerLevel}
          onDone={() => setShowAssess(false)}
        />
      )}
    </div>
  );
}

/* ─── Manager Level Selector ────────────────────────────────────── */

function ManagerLevelSelector({
  userId,
  skillId,
  currentLevel,
  onSaved,
  onDone,
}: {
  userId: string;
  skillId: string;
  currentLevel: number;
  onSaved: (level: number) => void;
  onDone: () => void;
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function handleSelect(level: number) {
    setError(null);
    startTransition(async () => {
      const result = await setManagerAssessment({ userId, skillId, level });
      if ("error" in result) {
        setError(result.error);
      } else {
        onSaved(level);
        onDone();
      }
    });
  }

  return (
    <div className="mt-2 flex items-center gap-2 rounded-lg bg-surface-raised p-3">
      <span className="text-xs text-fg-muted">{t.managerAssessment}</span>
      {[1, 2, 3, 4, 5].map((level) => (
        <button
          key={level}
          disabled={pending}
          onClick={() => handleSelect(level)}
          className={clsx(
            "flex h-8 w-8 items-center justify-center rounded-lg text-sm font-medium transition",
            level === currentLevel
              ? "bg-success text-on-success"
              : "bg-surface-raised text-fg-muted hover:bg-surface-hover"
          )}
        >
          {level}
        </button>
      ))}
      <button
        onClick={onDone}
        className="ml-auto text-xs text-fg-subtle hover:text-fg"
      >
        {messages.common.cancel}
      </button>
      {error && <span role="alert" className="text-xs text-danger-fg">{error}</span>}
    </div>
  );
}

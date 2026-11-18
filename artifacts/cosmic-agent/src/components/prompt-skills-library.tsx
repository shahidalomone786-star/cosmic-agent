import { useEffect, useState, useMemo, useRef, type FormEvent } from "react";
import { AnimatedIcon, AppIcon } from "../icons";
import { withSessionInit } from "@/lib/session-token";

export interface PromptItem {
  id: string;
  title: string;
  description: string;
  content: string;
  category: string;
  tags: string[];
  sourceRepo: string;
  originalSourcePath: string;
  license: string;
  importVersion: string;
  commitSha: string;
  featured?: boolean;
}

export interface SkillItem {
  id: string;
  slug: string;
  name: string;
  description: string;
  category: string;
  triggers: string[];
  tags: string[];
  compatibilityStatus: "compatible" | "requires-dependencies";
  requiredTools: string[];
  sourceRepo: string;
  originalFolder: string;
  commitSha: string;
  license: string;
  importVersion: string;
  featured?: boolean;
}

export interface UserSavedState {
  favoritePromptIds: string[];
  favoriteSkillIds: string[];
  recentPromptIds: string[];
  recentSkillIds: string[];
}

interface PromptSkillsLibraryProps {
  open: boolean;
  onClose: () => void;
  onAttachPrompt: (prompt: PromptItem) => void;
  onToggleSkill: (skill: SkillItem) => void;
  selectedSkillIds: string[];
  attachedPromptId?: string | null;
}

export function PromptSkillsLibrary({
  open,
  onClose,
  onAttachPrompt,
  onToggleSkill,
  selectedSkillIds,
  attachedPromptId,
}: PromptSkillsLibraryProps) {
  const [tab, setTab] = useState<"prompts" | "skills" | "saved">("prompts");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [selectedPromptCategory, setSelectedPromptCategory] = useState("All");
  const [selectedSkillCategory, setSelectedSkillCategory] = useState("All");
  const [skillCompatibilityFilter, setSkillCompatibilityFilter] = useState<"all" | "compatible" | "requires-dependencies">("all");

  const [prompts, setPrompts] = useState<PromptItem[]>([]);
  const [promptCategories, setPromptCategories] = useState<Record<string, number>>({});
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [skillCategories, setSkillCategories] = useState<Record<string, number>>({});
  const [savedState, setSavedState] = useState<UserSavedState>({
    favoritePromptIds: [],
    favoriteSkillIds: [],
    recentPromptIds: [],
    recentSkillIds: [],
  });

  const [loading, setLoading] = useState(false);
  const [activePreviewPrompt, setActivePreviewPrompt] = useState<PromptItem | null>(null);
  const [activePreviewSkill, setActivePreviewSkill] = useState<{
    skill: SkillItem;
    content: string;
    references: Array<{ name: string; content: string }>;
  } | null>(null);
  const [loadingSkillDetail, setLoadingSkillDetail] = useState(false);
  const [copiedContent, setCopiedContent] = useState(false);

  // Search debounce
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
    }, 220);
    return () => clearTimeout(timer);
  }, [search]);

  // Load saved state
  const loadSavedState = async () => {
    try {
      const res = await fetch("/api/library/saved", withSessionInit());
      if (res.ok) {
        const data = await res.json();
        setSavedState({
          favoritePromptIds: data.favoritePromptIds || [],
          favoriteSkillIds: data.favoriteSkillIds || [],
          recentPromptIds: data.recentPromptIds || [],
          recentSkillIds: data.recentSkillIds || [],
        });
      }
    } catch {
      // Ignore guest error
    }
  };

  // Load prompts
  const loadPrompts = async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (debouncedSearch) params.set("q", debouncedSearch);
      if (selectedPromptCategory !== "All") params.set("category", selectedPromptCategory);
      params.set("limit", "150");

      const res = await fetch(`/api/library/prompts?${params.toString()}`, withSessionInit());
      if (res.ok) {
        const data = await res.json();
        setPrompts(data.prompts || []);
        if (data.categories) setPromptCategories(data.categories);
      }
    } finally {
      setLoading(false);
    }
  };

  // Load skills
  const loadSkills = async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (debouncedSearch) params.set("q", debouncedSearch);
      if (selectedSkillCategory !== "All") params.set("category", selectedSkillCategory);
      if (skillCompatibilityFilter !== "all") params.set("compatibility", skillCompatibilityFilter);
      params.set("limit", "150");

      const res = await fetch(`/api/library/skills?${params.toString()}`, withSessionInit());
      if (res.ok) {
        const data = await res.json();
        setSkills(data.skills || []);
        if (data.categories) setSkillCategories(data.categories);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    loadSavedState();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (tab === "prompts") {
      loadPrompts();
    } else if (tab === "skills") {
      loadSkills();
    }
  }, [open, tab, debouncedSearch, selectedPromptCategory, selectedSkillCategory, skillCompatibilityFilter]);

  // Keyboard shortcut listener (Escape to close, or close preview)
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (activePreviewSkill) {
          setActivePreviewSkill(null);
        } else if (activePreviewPrompt) {
          setActivePreviewPrompt(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, activePreviewPrompt, activePreviewSkill, onClose]);

  // Toggle favorite handler
  const handleToggleFavorite = async (itemType: "prompt" | "skill", itemId: string) => {
    const isCurrentlyFav =
      itemType === "prompt"
        ? savedState.favoritePromptIds.includes(itemId)
        : savedState.favoriteSkillIds.includes(itemId);

    const nextFav = !isCurrentlyFav;

    setSavedState((prev) => {
      if (itemType === "prompt") {
        return {
          ...prev,
          favoritePromptIds: nextFav
            ? [...prev.favoritePromptIds, itemId]
            : prev.favoritePromptIds.filter((id) => id !== itemId),
        };
      } else {
        return {
          ...prev,
          favoriteSkillIds: nextFav
            ? [...prev.favoriteSkillIds, itemId]
            : prev.favoriteSkillIds.filter((id) => id !== itemId),
        };
      }
    });

    try {
      await fetch("/api/library/saved/favorite", withSessionInit({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemType, itemId, isFavorite: nextFav }),
      }));
    } catch {
      // Revert if error
    }
  };

  // View skill detail
  const handleViewSkillDetail = async (skill: SkillItem) => {
    setLoadingSkillDetail(true);
    try {
      const res = await fetch(`/api/library/skills/${encodeURIComponent(skill.id)}/content`, withSessionInit());
      if (res.ok) {
        const data = await res.json();
        setActivePreviewSkill({
          skill: data.skill,
          content: data.content,
          references: data.references || [],
        });
      }
    } finally {
      setLoadingSkillDetail(false);
    }
  };

  // Copy content helper
  const handleCopy = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedContent(true);
    setTimeout(() => setCopiedContent(false), 2000);
  };

  if (!open) return null;

  return (
    <div
      className="library-dialog-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !activePreviewPrompt && !activePreviewSkill) onClose();
      }}
    >
      <div className="library-dialog-modal" role="dialog" aria-modal="true" aria-labelledby="library-modal-title">
        {/* Header */}
        <div className="library-dialog-head">
          <div className="library-dialog-title">
            <div className="library-dialog-icon">
              <AppIcon name="chrome.sparkles" size={18} />
            </div>
            <div>
              <span className="repo-kicker">Curated AI Engineering Library</span>
              <h2 id="library-modal-title">Prompt &amp; Skills Library</h2>
            </div>
          </div>
          <div className="library-dialog-top-actions">
            <span className="library-badge-source">
              <AppIcon name="tools.read" size={12} /> 270+ Prompts · 450+ Skills
            </span>
            <button
              className="icon-button"
              type="button"
              onClick={onClose}
              aria-label="Close Library"
            >
              <AppIcon name="chrome.close" size={17} />
            </button>
          </div>
        </div>

        {/* Navigation Tabs & Search Toolbar */}
        <div className="library-toolbar">
          <div className="library-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "prompts"}
              className={`library-tab-btn ${tab === "prompts" ? "active" : ""}`}
              onClick={() => {
                setTab("prompts");
                setSearch("");
              }}
            >
              <AppIcon name="chrome.fileText" size={14} />
              <span>Prompts</span>
              <span className="library-tab-count">276</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "skills"}
              className={`library-tab-btn ${tab === "skills" ? "active" : ""}`}
              onClick={() => {
                setTab("skills");
                setSearch("");
              }}
            >
              <AppIcon name="roles.fixer" size={14} />
              <span>Agent Skills</span>
              <span className="library-tab-count">457</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "saved"}
              className={`library-tab-btn ${tab === "saved" ? "active" : ""}`}
              onClick={() => {
                setTab("saved");
                setSearch("");
              }}
            >
              <AppIcon name="chrome.bookmark" size={14} />
              <span>Saved &amp; Recent</span>
              {(savedState.favoritePromptIds.length > 0 || savedState.favoriteSkillIds.length > 0) && (
                <span className="library-tab-count active">
                  {savedState.favoritePromptIds.length + savedState.favoriteSkillIds.length}
                </span>
              )}
            </button>
          </div>

          {/* Search box */}
          <div className="library-search-box">
            <AppIcon name="chrome.search" size={14} className="search-icon" />
            <input
              type="text"
              placeholder={
                tab === "prompts"
                  ? "Search 270+ prompts (e.g. debug, micro-interaction, react)..."
                  : tab === "skills"
                  ? "Search 450+ skills (e.g. anti-ui-slop, testing, framer)..."
                  : "Filter saved items..."
              }
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              autoFocus
            />
            {search && (
              <button
                type="button"
                className="search-clear-btn"
                onClick={() => setSearch("")}
                aria-label="Clear search"
              >
                <AppIcon name="chrome.close" size={13} />
              </button>
            )}
            <kbd className="library-kbd-hint">Esc</kbd>
          </div>
        </div>

        {/* Filter Categories Bar */}
        {tab === "prompts" && (
          <div className="library-category-bar">
            <span className="cat-label">Categories:</span>
            <div className="category-scroll">
              <button
                type="button"
                className={`category-pill ${selectedPromptCategory === "All" ? "active" : ""}`}
                onClick={() => setSelectedPromptCategory("All")}
              >
                All ({prompts.length})
              </button>
              {Object.entries(promptCategories).map(([cat, count]) => (
                <button
                  key={cat}
                  type="button"
                  className={`category-pill ${selectedPromptCategory === cat ? "active" : ""}`}
                  onClick={() => setSelectedPromptCategory(cat)}
                >
                  {cat} ({count})
                </button>
              ))}
            </div>
          </div>
        )}

        {tab === "skills" && (
          <div className="library-filter-group">
            <div className="library-category-bar">
              <span className="cat-label">Categories:</span>
              <div className="category-scroll">
                <button
                  type="button"
                  className={`category-pill ${selectedSkillCategory === "All" ? "active" : ""}`}
                  onClick={() => setSelectedSkillCategory("All")}
                >
                  All ({skills.length})
                </button>
                {Object.entries(skillCategories).map(([cat, count]) => (
                  <button
                    key={cat}
                    type="button"
                    className={`category-pill ${selectedSkillCategory === cat ? "active" : ""}`}
                    onClick={() => setSelectedSkillCategory(cat)}
                  >
                    {cat} ({count})
                  </button>
                ))}
              </div>
            </div>

            <div className="library-compatibility-pills">
              <span className="cat-label">Runtime:</span>
              <button
                type="button"
                className={`compat-pill ${skillCompatibilityFilter === "all" ? "active" : ""}`}
                onClick={() => setSkillCompatibilityFilter("all")}
              >
                All Runtime
              </button>
              <button
                type="button"
                className={`compat-pill compat-green ${skillCompatibilityFilter === "compatible" ? "active" : ""}`}
                onClick={() => setSkillCompatibilityFilter("compatible")}
              >
                <AppIcon name="chrome.shield" size={12} /> Standard Workspace Compatible
              </button>
              <button
                type="button"
                className={`compat-pill compat-amber ${skillCompatibilityFilter === "requires-dependencies" ? "active" : ""}`}
                onClick={() => setSkillCompatibilityFilter("requires-dependencies")}
              >
                <AppIcon name="states.warning" size={12} /> Requires External Tools
              </button>
            </div>
          </div>
        )}

        {/* Content Body */}
        <div className="library-dialog-body">
          {/* TAB 1: PROMPTS */}
          {tab === "prompts" && (
            <div className="library-grid">
              {loading ? (
                <div className="library-empty-state">
                  <AnimatedIcon name="chrome.search" state="running" mode="loop" size={24} />
                  <p>Searching prompts catalog...</p>
                </div>
              ) : prompts.length === 0 ? (
                <div className="library-empty-state">
                  <AppIcon name="chrome.search" size={28} />
                  <h3>No prompts matched your search</h3>
                  <p>Try searching for different keywords like "react", "bug", "audit", or "design".</p>
                  <button
                    type="button"
                    className="library-reset-btn"
                    onClick={() => {
                      setSearch("");
                      setSelectedPromptCategory("All");
                    }}
                  >
                    Reset filters
                  </button>
                </div>
              ) : (
                prompts.map((p) => {
                  const isAttached = attachedPromptId === p.id;
                  const isFav = savedState.favoritePromptIds.includes(p.id);

                  return (
                    <div key={p.id} className={`library-card ${isAttached ? "is-attached" : ""}`}>
                      <div className="card-top">
                        <div className="card-category-badge">{p.category}</div>
                        <button
                          type="button"
                          className={`card-favorite-btn ${isFav ? "favorited" : ""}`}
                          onClick={() => handleToggleFavorite("prompt", p.id)}
                          aria-label={isFav ? "Remove favorite" : "Add to favorites"}
                        >
                          <AppIcon name="chrome.star" size={14} fill={isFav ? "currentColor" : "none"} />
                        </button>
                      </div>

                      <h3 className="card-title">{p.title}</h3>
                      <p className="card-description">{p.description}</p>

                      <div className="card-tags">
                        {p.tags.slice(0, 3).map((t) => (
                          <span key={t} className="card-tag">
                            #{t}
                          </span>
                        ))}
                        <span className="card-source">{p.sourceRepo}</span>
                      </div>

                      <div className="card-actions">
                        <button
                          type="button"
                          className="card-preview-btn"
                          onClick={() => setActivePreviewPrompt(p)}
                        >
                          Preview
                        </button>
                        <button
                          type="button"
                          className={`card-attach-btn ${isAttached ? "attached" : ""}`}
                          onClick={() => onAttachPrompt(p)}
                        >
                          {isAttached ? (
                            <>
                              <AppIcon name="chrome.check" size={13} /> Attached
                            </>
                          ) : (
                            <>
                              <AppIcon name="chrome.sparkles" size={13} /> Attach to Chat
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* TAB 2: SKILLS */}
          {tab === "skills" && (
            <div className="library-grid">
              {loading ? (
                <div className="library-empty-state">
                  <AnimatedIcon name="chrome.search" state="running" mode="loop" size={24} />
                  <p>Searching agent skills catalog...</p>
                </div>
              ) : skills.length === 0 ? (
                <div className="library-empty-state">
                  <AppIcon name="chrome.search" size={28} />
                  <h3>No skills matched your search</h3>
                  <p>Try searching for skills like "anti-ui-slop", "playwright", "review", or "testing".</p>
                  <button
                    type="button"
                    className="library-reset-btn"
                    onClick={() => {
                      setSearch("");
                      setSelectedSkillCategory("All");
                      setSkillCompatibilityFilter("all");
                    }}
                  >
                    Reset filters
                  </button>
                </div>
              ) : (
                skills.map((s) => {
                  const isSelected = selectedSkillIds.includes(s.id) || selectedSkillIds.includes(s.slug);
                  const isFav = savedState.favoriteSkillIds.includes(s.id);
                  const isCompatible = s.compatibilityStatus === "compatible";

                  return (
                    <div key={s.id} className={`library-card skill-card ${isSelected ? "is-attached" : ""}`}>
                      <div className="card-top">
                        <div className="card-category-badge">{s.category}</div>
                        <div className="card-top-right">
                          <span
                            className={`skill-compat-badge ${isCompatible ? "compat-ready" : "compat-notice"}`}
                            title={
                              isCompatible
                                ? "Runs directly within standard Cosmic Agent workspace"
                                : `Requires external tools: ${s.requiredTools.join(", ")}`
                            }
                          >
                            {isCompatible ? (
                              <>
                                <AppIcon name="chrome.shield" size={11} /> Compatible
                              </>
                            ) : (
                              <>
                                <AppIcon name="states.warning" size={11} /> Requires Tools
                              </>
                            )}
                          </span>
                          <button
                            type="button"
                            className={`card-favorite-btn ${isFav ? "favorited" : ""}`}
                            onClick={() => handleToggleFavorite("skill", s.id)}
                            aria-label={isFav ? "Remove favorite" : "Add to favorites"}
                          >
                            <AppIcon name="chrome.star" size={14} fill={isFav ? "currentColor" : "none"} />
                          </button>
                        </div>
                      </div>

                      <h3 className="card-title font-mono text-xs">{s.name}</h3>
                      <p className="card-description">{s.description}</p>

                      {s.triggers && s.triggers.length > 0 && (
                        <div className="card-triggers">
                          <span className="trigger-label">Triggers:</span>
                          <span className="trigger-text">"{s.triggers[0]}"</span>
                        </div>
                      )}

                      {!isCompatible && s.requiredTools.length > 0 && (
                        <div className="card-deps-notice">
                          <AppIcon name="states.warning" size={11} />
                          <span>Requires: {s.requiredTools[0]}</span>
                        </div>
                      )}

                      <div className="card-tags">
                        <span className="card-source">{s.sourceRepo} · MIT</span>
                      </div>

                      <div className="card-actions">
                        <button
                          type="button"
                          className="card-preview-btn"
                          onClick={() => handleViewSkillDetail(s)}
                          disabled={loadingSkillDetail}
                        >
                          View Details
                        </button>
                        <button
                          type="button"
                          className={`card-attach-btn ${isSelected ? "attached" : ""}`}
                          onClick={() => onToggleSkill(s)}
                        >
                          {isSelected ? (
                            <>
                              <AppIcon name="chrome.check" size={13} /> Active in Chat
                            </>
                          ) : (
                            <>
                              <AppIcon name="roles.fixer" size={13} /> Add Skill to Chat
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* TAB 3: SAVED & RECENT */}
          {tab === "saved" && (
            <div className="library-saved-container">
              {/* Favorites Section */}
              <div className="saved-section">
                <div className="saved-section-head">
                  <AppIcon name="chrome.star" size={16} className="text-amber-400" fill="currentColor" />
                  <h3>Favorite Prompts &amp; Skills</h3>
                </div>

                {savedState.favoritePromptIds.length === 0 && savedState.favoriteSkillIds.length === 0 ? (
                  <p className="saved-empty-hint">
                    No favorites saved yet. Star any prompt or skill in the library to access them here quickly.
                  </p>
                ) : (
                  <div className="saved-chips-grid">
                    {savedState.favoritePromptIds.map((id) => (
                      <div key={id} className="saved-chip prompt">
                        <AppIcon name="chrome.fileText" size={13} />
                        <span>{id.replace(/^prompt-/, "").replace(/-/g, " ")}</span>
                        <button
                          type="button"
                          onClick={() => handleToggleFavorite("prompt", id)}
                          title="Remove favorite"
                        >
                          <AppIcon name="chrome.close" size={12} />
                        </button>
                      </div>
                    ))}
                    {savedState.favoriteSkillIds.map((id) => (
                      <div key={id} className="saved-chip skill">
                        <AppIcon name="roles.fixer" size={13} />
                        <span>{id.replace(/^skill-/, "")}</span>
                        <button
                          type="button"
                          onClick={() => handleToggleFavorite("skill", id)}
                          title="Remove favorite"
                        >
                          <AppIcon name="chrome.close" size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Recents Section */}
              <div className="saved-section">
                <div className="saved-section-head">
                  <AppIcon name="chrome.clock" size={16} className="text-zinc-400" />
                  <h3>Recently Used in Conversations</h3>
                </div>

                {savedState.recentPromptIds.length === 0 && savedState.recentSkillIds.length === 0 ? (
                  <p className="saved-empty-hint">
                    Items you attach or execute in Cosmic Agent conversations will appear in this history list.
                  </p>
                ) : (
                  <div className="saved-chips-grid">
                    {savedState.recentPromptIds.map((id) => (
                      <div key={`recent-${id}`} className="saved-chip prompt">
                        <AppIcon name="chrome.fileText" size={13} />
                        <span>{id.replace(/^prompt-/, "").replace(/-/g, " ")}</span>
                      </div>
                    ))}
                    {savedState.recentSkillIds.map((id) => (
                      <div key={`recent-${id}`} className="saved-chip skill">
                        <AppIcon name="roles.fixer" size={13} />
                        <span>{id.replace(/^skill-/, "")}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="library-dialog-footer">
          <div className="footer-badges">
            <span className="footer-status-pill">
              <AppIcon name="chrome.shield" size={13} /> Strict Sandbox &amp; Subordinate Guidance Policy
            </span>
            {selectedSkillIds.length > 0 && (
              <span className="footer-active-skills">
                <AppIcon name="roles.fixer" size={12} /> {selectedSkillIds.length} Skill{selectedSkillIds.length === 1 ? "" : "s"} attached to current conversation
              </span>
            )}
          </div>
          <button type="button" className="library-close-action" onClick={onClose}>
            Done
          </button>
        </div>
      </div>

      {/* PROMPT PREVIEW MODAL */}
      {activePreviewPrompt && (
        <div
          className="library-preview-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActivePreviewPrompt(null);
          }}
        >
          <div className="library-preview-card" role="dialog" aria-labelledby="preview-prompt-title">
            <div className="preview-card-head">
              <div>
                <span className="repo-kicker">{activePreviewPrompt.category}</span>
                <h3 id="preview-prompt-title">{activePreviewPrompt.title}</h3>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setActivePreviewPrompt(null)}
                aria-label="Close Preview"
              >
                <AppIcon name="chrome.close" size={16} />
              </button>
            </div>

            <div className="preview-card-body">
              <div className="preview-meta-row">
                <span>License: {activePreviewPrompt.license}</span>
                <span>Source: {activePreviewPrompt.sourceRepo}</span>
                <span>Commit: {activePreviewPrompt.commitSha.slice(0, 8)}</span>
              </div>
              <div className="preview-text-container">
                <pre>{activePreviewPrompt.content}</pre>
              </div>
            </div>

            <div className="preview-card-footer">
              <button
                type="button"
                className="preview-copy-btn"
                onClick={() => handleCopy(activePreviewPrompt.content)}
              >
                {copiedContent ? <AppIcon name="chrome.check" size={14} /> : <AppIcon name="chrome.copy" size={14} />}
                {copiedContent ? "Copied!" : "Copy Text"}
              </button>
              <button
                type="button"
                className="card-attach-btn"
                onClick={() => {
                  onAttachPrompt(activePreviewPrompt);
                  setActivePreviewPrompt(null);
                }}
              >
                <AppIcon name="chrome.sparkles" size={14} /> Attach to Chat
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SKILL DETAIL MODAL */}
      {activePreviewSkill && (
        <div
          className="library-preview-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActivePreviewSkill(null);
          }}
        >
          <div className="library-preview-card skill-preview" role="dialog" aria-labelledby="preview-skill-title">
            <div className="preview-card-head">
              <div>
                <span className="repo-kicker">Agent Skill · {activePreviewSkill.skill.category}</span>
                <h3 id="preview-skill-title" className="font-mono">
                  {activePreviewSkill.skill.name}
                </h3>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setActivePreviewSkill(null)}
                aria-label="Close Preview"
              >
                <AppIcon name="chrome.close" size={16} />
              </button>
            </div>

            <div className="preview-card-body">
              <div className="preview-meta-row">
                <span
                  className={`skill-compat-badge ${
                    activePreviewSkill.skill.compatibilityStatus === "compatible"
                      ? "compat-ready"
                      : "compat-notice"
                  }`}
                >
                  {activePreviewSkill.skill.compatibilityStatus === "compatible" ? (
                    <>
                      <AppIcon name="chrome.shield" size={12} /> Standard Workspace Compatible
                    </>
                  ) : (
                    <>
                      <AppIcon name="states.warning" size={12} /> Requires External Runtime
                    </>
                  )}
                </span>
                <span>Source: {activePreviewSkill.skill.sourceRepo}</span>
                <span>License: {activePreviewSkill.skill.license}</span>
              </div>

              {activePreviewSkill.skill.requiredTools.length > 0 && (
                <div className="preview-warning-banner">
                  <AppIcon name="states.warning" size={15} />
                  <div>
                    <strong>Required Tools / External Dependencies:</strong>
                    <p>{activePreviewSkill.skill.requiredTools.join(", ")}</p>
                    <small>
                      Cosmic Agent enforces sandbox boundaries. If this skill invokes tools unavailable in your workspace, the agent will report missing capabilities rather than fabricating execution.
                    </small>
                  </div>
                </div>
              )}

              <div className="preview-instructions-title">
                <AppIcon name="chrome.fileText" size={14} /> Verified SKILL.md Instructions:
              </div>
              <div className="preview-text-container">
                <pre>{activePreviewSkill.content}</pre>
              </div>

              {activePreviewSkill.references.length > 0 && (
                <div className="preview-references-section">
                  <h4>Bundled Sanitized References ({activePreviewSkill.references.length}):</h4>
                  {activePreviewSkill.references.map((ref) => (
                    <details key={ref.name} className="preview-ref-item">
                      <summary>{ref.name}</summary>
                      <pre>{ref.content}</pre>
                    </details>
                  ))}
                </div>
              )}
            </div>

            <div className="preview-card-footer">
              <button
                type="button"
                className="preview-copy-btn"
                onClick={() => handleCopy(activePreviewSkill.content)}
              >
                {copiedContent ? <AppIcon name="chrome.check" size={14} /> : <AppIcon name="chrome.copy" size={14} />}
                {copiedContent ? "Copied" : "Copy Instructions"}
              </button>
              <button
                type="button"
                className="card-attach-btn"
                onClick={() => {
                  onToggleSkill(activePreviewSkill.skill);
                  setActivePreviewSkill(null);
                }}
              >
                {selectedSkillIds.includes(activePreviewSkill.skill.id) ||
                selectedSkillIds.includes(activePreviewSkill.skill.slug) ? (
                  <>
                    <AppIcon name="chrome.check" size={14} /> Remove from Chat
                  </>
                ) : (
                  <>
                    <AppIcon name="roles.fixer" size={14} /> Add Skill to Chat
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

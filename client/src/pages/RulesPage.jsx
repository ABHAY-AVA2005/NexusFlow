import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ReactFlowProvider, useReactFlow } from '@xyflow/react';
import {
  CheckCircle2,
  Maximize2,
  Play,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Square,
  Trash2,
  X
} from 'lucide-react';
import {
  activateRule,
  createRule,
  deactivateRule,
  deleteRule,
  fetchRuleByGraphId,
  fetchRules,
  updateRule
} from '../services/api';
import { NodePalette } from '../components/rules/NodePalette';
import { NodeConfigPanel } from '../components/rules/NodeConfigPanel';
import { RuleFlowCanvas } from '../components/rules/RuleFlowCanvas';
import { StatusBadge } from '../components/StatusBadge';
import { EmptyState, ErrorBanner, LoadingState } from '../components/StateNotice';
import { useAuth } from '../context/AuthContext';
import { formatDateTime } from '../utils/formatters';
import {
  createDefaultStarterGraph,
  flowGraphToRulePayload,
  getNodeMeta,
  ruleToFlowGraph,
  validateRuleGraph
} from '../utils/ruleGraph';

function makeNodeId(type, existingNodes) {
  const existingIds = new Set(existingNodes.map((n) => n.id));
  let counter = existingNodes.filter((n) => n.type === type).length + 1;
  while (existingIds.has(`${type}-${counter}`)) {
    counter += 1;
  }
  return `${type}-${counter}`;
}

function createEmptyRuleDraft(starter = true) {
  const graph = starter ? createDefaultStarterGraph() : { nodes: [], edges: [] };
  return {
    mode: 'create',
    graphId: '',
    name: '',
    description: '',
    scope: {
      deviceId: 'all',
      deviceType: 'all',
      location: 'all'
    },
    active: false,
    isLive: false,
    runtime: null,
    createdAt: null,
    updatedAt: null,
    nodes: graph.nodes,
    edges: graph.edges
  };
}

function RulesWorkspace({ liveRuleEvent, refreshSignal, onRulesMutated, permissions: propPermissions }) {
  const { fitView } = useReactFlow();
  const { permissions: ctxPermissions } = useAuth();
  const permissions = propPermissions || ctxPermissions;
  const canEditRules = Boolean(permissions?.canCreateEditRules);
  const canToggleRules = Boolean(permissions?.canToggleRules);
  const canDeleteRules = Boolean(permissions?.canDeleteRules);

  const [rules, setRules] = useState([]);
  const [rulesLoading, setRulesLoading] = useState(true);
  const [rulesError, setRulesError] = useState('');

  const [draft, setDraft] = useState(() => createEmptyRuleDraft(true));
  const [selectedNodeId, setSelectedNodeId] = useState(null);
  const [isDirty, setIsDirty] = useState(false);

  const [busyAction, setBusyAction] = useState('');
  const [validationErrors, setValidationErrors] = useState([]);
  const [apiError, setApiError] = useState({ message: '', details: [] });
  const [notice, setNotice] = useState(null); // { type: 'success' | 'info', message: string }
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);

  const isLockedActive = draft.mode === 'edit' && (draft.active || draft.isLive);
  const isEditorReadOnly = isLockedActive || !canEditRules;

  const loadRulesList = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setRulesLoading(true);
    setRulesError('');
    try {
      const res = await fetchRules();
      const list = Array.isArray(res.data) ? res.data : [];
      setRules(list);
      return list;
    } catch (err) {
      setRulesError(err.message || 'Failed to load visual rules.');
      return [];
    } finally {
      setRulesLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRulesList();
  }, [loadRulesList, refreshSignal]);

  useEffect(() => {
    if (!liveRuleEvent?.graphId) return;

    if (liveRuleEvent.kind === 'executed') {
      setRules((prev) =>
        prev.map((rule) =>
          rule.graphId === liveRuleEvent.graphId
            ? {
                ...rule,
                active: true,
                isLive: true,
                runtime: {
                  ...(rule.runtime || {}),
                  executionCount: liveRuleEvent.executionCount,
                  alertCount: liveRuleEvent.alertCount,
                  lastAlertAt: liveRuleEvent.lastAlertAt ?? rule.runtime?.lastAlertAt ?? null,
                  activatedAt: liveRuleEvent.activatedAt ?? rule.runtime?.activatedAt ?? null
                }
              }
            : rule
        )
      );

      setDraft((prev) => {
        if (prev.mode !== 'edit' || prev.graphId !== liveRuleEvent.graphId) return prev;
        return {
          ...prev,
          active: true,
          isLive: true,
          runtime: {
            ...(prev.runtime || {}),
            executionCount: liveRuleEvent.executionCount,
            alertCount: liveRuleEvent.alertCount,
            lastAlertAt: liveRuleEvent.lastAlertAt ?? prev.runtime?.lastAlertAt ?? null,
            activatedAt: liveRuleEvent.activatedAt ?? prev.runtime?.activatedAt ?? null
          }
        };
      });
      return;
    }

    if (liveRuleEvent.kind === 'status') {
      if (liveRuleEvent.event === 'deleted') {
        setRules((prev) => prev.filter((rule) => rule.graphId !== liveRuleEvent.graphId));
        setDraft((prev) => {
          if (prev.mode === 'edit' && prev.graphId === liveRuleEvent.graphId) {
            return createEmptyRuleDraft(true);
          }
          return prev;
        });
        return;
      }

      if (liveRuleEvent.event === 'created' || liveRuleEvent.event === 'updated') {
        loadRulesList({ silent: true });
      }

      setRules((prev) =>
        prev.map((rule) =>
          rule.graphId === liveRuleEvent.graphId
            ? {
                ...rule,
                active: Boolean(liveRuleEvent.active),
                isLive: Boolean(liveRuleEvent.isLive),
                runtime: liveRuleEvent.isLive
                  ? { ...(rule.runtime || {}), ...(liveRuleEvent.runtime || {}) }
                  : null
              }
            : rule
        )
      );

      setDraft((prev) => {
        if (prev.mode !== 'edit' || prev.graphId !== liveRuleEvent.graphId) return prev;
        return {
          ...prev,
          active: Boolean(liveRuleEvent.active),
          isLive: Boolean(liveRuleEvent.isLive),
          runtime: liveRuleEvent.isLive
            ? { ...(prev.runtime || {}), ...(liveRuleEvent.runtime || {}) }
            : null
        };
      });
    }
  }, [liveRuleEvent, loadRulesList]);

  const clearFeedback = () => {
    setValidationErrors([]);
    setApiError({ message: '', details: [] });
    setNotice(null);
  };

  const applyLoadedRule = useCallback((ruleDoc) => {
    const { nodes, edges } = ruleToFlowGraph(ruleDoc);
    setDraft({
      mode: 'edit',
      graphId: ruleDoc.graphId,
      name: ruleDoc.name || '',
      description: ruleDoc.description || '',
      scope: {
        deviceId: ruleDoc.scope?.deviceId || 'all',
        deviceType: ruleDoc.scope?.deviceType || 'all',
        location: ruleDoc.scope?.location || 'all'
      },
      active: Boolean(ruleDoc.active),
      isLive: Boolean(ruleDoc.isLive),
      runtime: ruleDoc.runtime || null,
      createdAt: ruleDoc.createdAt || null,
      updatedAt: ruleDoc.updatedAt || null,
      nodes,
      edges
    });
    setSelectedNodeId(null);
    setIsDirty(false);
    setConfirmDeleteId(null);
    setTimeout(() => {
      try {
        fitView({ padding: 0.2, duration: 200 });
      } catch (_) {}
    }, 30);
  }, [fitView]);

  const handleOpenRule = async (graphId) => {
    clearFeedback();
    setBusyAction(`open:${graphId}`);
    try {
      const res = await fetchRuleByGraphId(graphId);
      if (res.data) {
        applyLoadedRule(res.data);
      }
    } catch (err) {
      setApiError({
        message: err.message || `Failed to open rule "${graphId}".`,
        details: err.errors || []
      });
    } finally {
      setBusyAction('');
    }
  };

  const handleNewRule = () => {
    clearFeedback();
    setConfirmDeleteId(null);
    setDraft(createEmptyRuleDraft(true));
    setSelectedNodeId(null);
    setIsDirty(false);
    setTimeout(() => {
      try {
        fitView({ padding: 0.2, duration: 200 });
      } catch (_) {}
    }, 30);
  };

  const handleNodesChangeRaw = useCallback((updater, markDirty = true) => {
    setDraft((prev) => {
      const nextNodes = typeof updater === 'function' ? updater(prev.nodes) : updater;
      return { ...prev, nodes: nextNodes };
    });
    if (markDirty) setIsDirty(true);
  }, []);

  const handleEdgesChangeRaw = useCallback((updater, markDirty = true) => {
    setDraft((prev) => {
      const nextEdges = typeof updater === 'function' ? updater(prev.edges) : updater;
      return { ...prev, edges: nextEdges };
    });
    if (markDirty) setIsDirty(true);
  }, []);

  const addNodeAtPosition = useCallback((nodeType, position) => {
    if (isEditorReadOnly) return;
    const meta = getNodeMeta(nodeType);
    setDraft((prev) => {
      const id = makeNodeId(nodeType, prev.nodes);
      const fallbackPos = position || {
        x: 90 + (prev.nodes.length % 4) * 230,
        y: 100 + Math.floor(prev.nodes.length / 4) * 140
      };
      const newNode = {
        id,
        type: nodeType,
        position: {
          x: Math.round(fallbackPos.x),
          y: Math.round(fallbackPos.y)
        },
        data: {
          label: meta.defaultLabel,
          config: meta.defaultConfig()
        }
      };
      setSelectedNodeId(id);
      return {
        ...prev,
        nodes: [...prev.nodes, newNode]
      };
    });
    setIsDirty(true);
    setValidationErrors([]);
  }, [isEditorReadOnly]);

  const handleDeleteNode = useCallback((nodeId) => {
    if (isEditorReadOnly) return;
    setDraft((prev) => ({
      ...prev,
      nodes: prev.nodes.filter((n) => n.id !== nodeId),
      edges: prev.edges.filter((e) => e.source !== nodeId && e.target !== nodeId)
    }));
    setSelectedNodeId((curr) => (curr === nodeId ? null : curr));
    setIsDirty(true);
  }, [isEditorReadOnly]);

  const handleDeleteSelected = useCallback(() => {
    if (isEditorReadOnly) return;
    setDraft((prev) => {
      const selectedNodeIds = new Set(
        prev.nodes.filter((n) => n.selected || n.id === selectedNodeId).map((n) => n.id)
      );
      const nextNodes = prev.nodes.filter((n) => !selectedNodeIds.has(n.id));
      const nextEdges = prev.edges.filter(
        (e) => !e.selected && !selectedNodeIds.has(e.source) && !selectedNodeIds.has(e.target)
      );
      return { ...prev, nodes: nextNodes, edges: nextEdges };
    });
    setSelectedNodeId(null);
    setIsDirty(true);
  }, [isEditorReadOnly, selectedNodeId]);

  const handleSaveNodeConfig = useCallback((nodeId, updates) => {
    if (isEditorReadOnly) return;
    setDraft((prev) => ({
      ...prev,
      nodes: prev.nodes.map((node) =>
        node.id === nodeId
          ? {
              ...node,
              data: {
                ...node.data,
                label: updates.label,
                config: updates.config
              }
            }
          : node
      )
    }));
    setIsDirty(true);
    setValidationErrors([]);
    setNotice({ type: 'success', message: `Updated configuration for node "${nodeId}".` });
  }, [isEditorReadOnly]);

  const handleValidateClick = () => {
    clearFeedback();
    const result = validateRuleGraph({
      graphId: draft.graphId,
      name: draft.name,
      nodes: draft.nodes,
      edges: draft.edges
    });
    if (!result.valid) {
      setValidationErrors(result.errors);
    } else {
      setNotice({
        type: 'success',
        message: `Graph validation passed (${draft.nodes.length} nodes, ${draft.edges.length} connections).`
      });
    }
  };

  const handleSaveRule = async () => {
    clearFeedback();
    if (!canEditRules) {
      setApiError({
        message: 'Read-only role: creating or modifying rules requires Operator or Admin permissions.',
        details: []
      });
      return;
    }
    if (isLockedActive) {
      setApiError({
        message: 'Active rules cannot be edited directly. Deactivate the rule first.',
        details: []
      });
      return;
    }

    const validation = validateRuleGraph({
      graphId: draft.graphId,
      name: draft.name,
      nodes: draft.nodes,
      edges: draft.edges
    });

    if (!validation.valid) {
      setValidationErrors(validation.errors);
      return;
    }

    const payload = flowGraphToRulePayload(draft);
    setBusyAction('save');

    try {
      if (draft.mode === 'create') {
        const res = await createRule(payload);
        const created = res.data;
        await loadRulesList({ silent: true });
        if (created) {
          applyLoadedRule(created);
        }
        setNotice({
          type: 'success',
          message: `Rule "${payload.name}" (${payload.graphId}) created successfully.`
        });
      } else {
        const { graphId, ...updateBody } = payload;
        const res = await updateRule(graphId, updateBody);
        const updated = res.data;
        await loadRulesList({ silent: true });
        if (updated) {
          applyLoadedRule(updated);
        }
        setNotice({
          type: 'success',
          message: `Rule "${payload.name}" (${graphId}) saved successfully.`
        });
      }
      onRulesMutated?.();
    } catch (err) {
      setApiError({
        message: err.message || 'Failed to save rule.',
        details: err.errors || []
      });
    } finally {
      setBusyAction('');
    }
  };

  const handleActivate = async () => {
    clearFeedback();
    if (draft.mode !== 'edit' || !draft.graphId) return;

    if (isDirty) {
      setValidationErrors(['You have unsaved changes. Save the rule before activating it.']);
      return;
    }

    setBusyAction('activate');
    try {
      await activateRule(draft.graphId);
      const [freshRes] = await Promise.all([
        fetchRuleByGraphId(draft.graphId),
        loadRulesList({ silent: true })
      ]);
      if (freshRes?.data) {
        applyLoadedRule(freshRes.data);
      }
      onRulesMutated?.();
      setNotice({
        type: 'success',
        message: `Rule "${draft.graphId}" activated and subscribed to the live telemetry stream.`
      });
    } catch (err) {
      setApiError({
        message: err.message || `Failed to activate rule "${draft.graphId}".`,
        details: err.errors || []
      });
    } finally {
      setBusyAction('');
    }
  };

  const handleDeactivate = async () => {
    clearFeedback();
    if (draft.mode !== 'edit' || !draft.graphId) return;

    setBusyAction('deactivate');
    try {
      await deactivateRule(draft.graphId);
      const [freshRes] = await Promise.all([
        fetchRuleByGraphId(draft.graphId),
        loadRulesList({ silent: true })
      ]);
      if (freshRes?.data) {
        applyLoadedRule(freshRes.data);
      }
      onRulesMutated?.();
      setNotice({
        type: 'success',
        message: `Rule "${draft.graphId}" deactivated and detached from the live telemetry stream.`
      });
    } catch (err) {
      setApiError({
        message: err.message || `Failed to deactivate rule "${draft.graphId}".`,
        details: err.errors || []
      });
    } finally {
      setBusyAction('');
    }
  };

  const handleDeleteRule = async (graphId) => {
    clearFeedback();
    setBusyAction(`delete:${graphId}`);
    try {
      await deleteRule(graphId);
      await loadRulesList({ silent: true });
      onRulesMutated?.();
      if (draft.mode === 'edit' && draft.graphId === graphId) {
        setDraft(createEmptyRuleDraft(true));
        setSelectedNodeId(null);
        setIsDirty(false);
      }
      setConfirmDeleteId(null);
      setNotice({
        type: 'success',
        message: `Rule "${graphId}" deleted successfully.`
      });
    } catch (err) {
      setApiError({
        message: err.message || `Failed to delete rule "${graphId}".`,
        details: err.errors || []
      });
    } finally {
      setBusyAction('');
    }
  };

  const selectedNode = useMemo(
    () => draft.nodes.find((n) => n.id === selectedNodeId) || null,
    [draft.nodes, selectedNodeId]
  );

  const hasSelection = useMemo(
    () =>
      Boolean(selectedNodeId) ||
      draft.nodes.some((n) => n.selected) ||
      draft.edges.some((e) => e.selected),
    [selectedNodeId, draft.nodes, draft.edges]
  );

  const statusBadgeValue =
    draft.mode === 'create'
      ? 'pending'
      : draft.isLive
        ? 'live'
        : draft.active
          ? 'active'
          : 'inactive';

  const statusBadgeLabel =
    draft.mode === 'create'
      ? 'Draft (Unsaved)'
      : draft.isLive
        ? 'Live'
        : draft.active
          ? 'Active'
          : 'Inactive';

  return (
    <div className="stack-lg">
      {/* Notifications & Errors */}
      {notice && (
        <div className="success-banner" role="status">
          <div className="success-banner-body">
            <CheckCircle2 size={18} />
            <span>{notice.message}</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setNotice(null)}
            aria-label="Dismiss message"
          >
            <X size={14} />
          </button>
        </div>
      )}

      <ErrorBanner message={apiError.message} details={apiError.details} />

      {validationErrors.length > 0 && (
        <ErrorBanner
          message="Graph validation failed. Resolve the following issues before saving:"
          details={validationErrors}
        />
      )}

      {/* Rule Execution Status & Metadata Panel */}
      <section className="panel">
        <div className="panel-header" style={{ marginBottom: 12 }}>
          <div>
            <div className="badge-group">
              <h2 className="panel-title">
                {draft.mode === 'create'
                  ? 'New Visual Rule'
                  : draft.name || draft.graphId}
              </h2>
              <StatusBadge value={statusBadgeValue} label={statusBadgeLabel} />
              {isDirty && <span className="badge badge-warning">Unsaved Changes</span>}
            </div>
            <p className="panel-subtitle">
              {draft.mode === 'create'
                ? 'Design a visual telemetry rule graph, validate connections, and save to backend.'
                : `Rule ID: ${draft.graphId} · Created: ${formatDateTime(draft.createdAt)} · Updated: ${formatDateTime(draft.updatedAt)}`}
            </p>
          </div>

          <div className="rule-header-actions">
            {canEditRules && (
              <>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleNewRule}
                  disabled={Boolean(busyAction)}
                >
                  <Plus size={14} />
                  New Rule
                </button>

                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleValidateClick}
                  disabled={Boolean(busyAction)}
                >
                  <ShieldCheck size={14} />
                  Validate
                </button>

                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={handleSaveRule}
                  disabled={Boolean(busyAction) || isLockedActive}
                  title={isLockedActive ? 'Deactivate the rule before saving edits' : 'Save rule to backend'}
                >
                  <Save size={14} />
                  {busyAction === 'save'
                    ? 'Saving...'
                    : draft.mode === 'create'
                      ? 'Create Rule'
                      : 'Save Changes'}
                </button>
              </>
            )}

            {canToggleRules && draft.mode === 'edit' && !draft.active && !draft.isLive && (
              <button
                type="button"
                className="btn btn-success btn-sm"
                onClick={handleActivate}
                disabled={Boolean(busyAction) || isDirty}
                title={isDirty ? 'Save your changes before activating' : 'Activate rule on live telemetry stream'}
              >
                <Play size={14} />
                {busyAction === 'activate' ? 'Activating...' : 'Activate'}
              </button>
            )}

            {canToggleRules && draft.mode === 'edit' && (draft.active || draft.isLive) && (
              <button
                type="button"
                className="btn btn-warning btn-sm"
                onClick={handleDeactivate}
                disabled={Boolean(busyAction)}
              >
                <Square size={14} />
                {busyAction === 'deactivate' ? 'Deactivating...' : 'Deactivate'}
              </button>
            )}
          </div>
        </div>

        {/* Status Metrics Strip */}
        <div className="rule-status-strip">
          <div className="rule-status-chip">
            <span className="detail-label">Rule Name</span>
            <strong>{draft.name.trim() || 'Untitled Draft'}</strong>
          </div>
          <div className="rule-status-chip">
            <span className="detail-label">Rule ID</span>
            <code className="code-tag">{draft.graphId.trim() || 'unsaved-id'}</code>
          </div>
          <div className="rule-status-chip">
            <span className="detail-label">Status</span>
            <StatusBadge value={statusBadgeValue} label={statusBadgeLabel} />
          </div>
          <div className="rule-status-chip">
            <span className="detail-label">Nodes</span>
            <strong>{draft.nodes.length}</strong>
          </div>
          <div className="rule-status-chip">
            <span className="detail-label">Connections</span>
            <strong>{draft.edges.length}</strong>
          </div>
          {draft.mode === 'edit' && (
            <div className="rule-status-chip">
              <span className="detail-label">Live Executions / Alerts</span>
              <strong>
                {draft.runtime?.executionCount ?? 0} / {draft.runtime?.alertCount ?? 0}
              </strong>
            </div>
          )}
        </div>

        {!canEditRules && (
          <div className="info-banner" role="status" style={{ marginBottom: 12 }}>
            <span>Read-only access (Viewer role): creating, editing, activating, and deleting rules are restricted.</span>
          </div>
        )}

        {/* Rule Metadata & Scope Inputs */}
        <div className="rule-meta-grid">
          <label className="field">
            <span>Graph ID *</span>
            <input
              type="text"
              value={draft.graphId}
              disabled={draft.mode === 'edit' || isEditorReadOnly}
              onChange={(e) => {
                setDraft((prev) => ({ ...prev, graphId: e.target.value }));
                setIsDirty(true);
              }}
              placeholder="e.g. furnace-overheat-rule"
            />
          </label>

          <label className="field">
            <span>Rule Name *</span>
            <input
              type="text"
              value={draft.name}
              disabled={isEditorReadOnly}
              onChange={(e) => {
                setDraft((prev) => ({ ...prev, name: e.target.value }));
                setIsDirty(true);
              }}
              placeholder="e.g. Furnace Overheat Alert"
            />
          </label>

          <label className="field">
            <span>Description</span>
            <input
              type="text"
              value={draft.description}
              disabled={isEditorReadOnly}
              onChange={(e) => {
                setDraft((prev) => ({ ...prev, description: e.target.value }));
                setIsDirty(true);
              }}
              placeholder="Optional description"
            />
          </label>

          <label className="field">
            <span>Scope: Device ID</span>
            <input
              type="text"
              value={draft.scope.deviceId}
              disabled={isEditorReadOnly}
              onChange={(e) => {
                setDraft((prev) => ({
                  ...prev,
                  scope: { ...prev.scope, deviceId: e.target.value }
                }));
                setIsDirty(true);
              }}
              placeholder="all"
            />
          </label>

          <label className="field">
            <span>Scope: Device Type</span>
            <input
              type="text"
              value={draft.scope.deviceType}
              disabled={isEditorReadOnly}
              onChange={(e) => {
                setDraft((prev) => ({
                  ...prev,
                  scope: { ...prev.scope, deviceType: e.target.value }
                }));
                setIsDirty(true);
              }}
              placeholder="all"
            />
          </label>

          <label className="field">
            <span>Scope: Location</span>
            <input
              type="text"
              value={draft.scope.location}
              disabled={isEditorReadOnly}
              onChange={(e) => {
                setDraft((prev) => ({
                  ...prev,
                  scope: { ...prev.scope, location: e.target.value }
                }));
                setIsDirty(true);
              }}
              placeholder="all"
            />
          </label>
        </div>
      </section>

      {/* Visual Editor Workspace: Palette | React Flow Canvas | Config Inspector */}
      <section className="rule-builder-workspace">
        <aside className="panel rule-sidebar-panel">
          <NodePalette
            disabled={isEditorReadOnly}
            onAddNode={(nodeType) => addNodeAtPosition(nodeType)}
          />
        </aside>

        <div className="panel rule-canvas-panel">
          <div className="rule-canvas-toolbar">
            <div className="cell-muted">
              {!canEditRules
                ? 'Read-Only Mode (Viewer): Inspect rule topology below.'
                : isLockedActive
                  ? 'Locked (Active Rule): Deactivate to modify nodes or connections.'
                  : 'Connect right handles to left handles. Select a node or edge and press Delete to remove.'}
            </div>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => fitView({ padding: 0.2, duration: 250 })}
              >
                <Maximize2 size={13} />
                Fit View
              </button>
              {canEditRules && (
                <button
                  type="button"
                  className="btn btn-danger-outline btn-xs"
                  disabled={isEditorReadOnly || !hasSelection}
                  onClick={handleDeleteSelected}
                >
                  <Trash2 size={13} />
                  Delete Selected
                </button>
              )}
            </div>
          </div>

          <RuleFlowCanvas
            nodes={draft.nodes}
            edges={draft.edges}
            readOnly={isEditorReadOnly}
            selectedNodeId={selectedNodeId}
            onNodesChangeRaw={handleNodesChangeRaw}
            onEdgesChangeRaw={handleEdgesChangeRaw}
            onSelectNode={setSelectedNodeId}
            onSelectEditNode={setSelectedNodeId}
            onDeleteNode={handleDeleteNode}
            onDropNewNode={addNodeAtPosition}
            onConnectionRejected={(msg) => setValidationErrors([msg])}
          />
        </div>

        <aside className="panel rule-config-panel">
          <NodeConfigPanel
            node={selectedNode}
            disabled={isEditorReadOnly}
            onSave={handleSaveNodeConfig}
            onCancel={() => setSelectedNodeId(null)}
            onDelete={handleDeleteNode}
          />
        </aside>
      </section>

      {/* Saved Rules Library */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Saved Visual Rules</h2>
            <p className="panel-subtitle">
              Manage rules persisted in MongoDB via /api/rules ({rules.length} total)
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => loadRulesList()}
            disabled={rulesLoading}
          >
            <RefreshCw size={14} />
            Refresh Rules
          </button>
        </div>

        <ErrorBanner message={rulesError} onRetry={() => loadRulesList()} />

        {rulesLoading ? (
          <LoadingState message="Loading saved rules..." />
        ) : rules.length === 0 ? (
          <EmptyState
            title="No rules saved yet"
            description="Build your first rule graph above and click Create Rule to persist it."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Rule</th>
                  <th>Graph ID</th>
                  <th>Status</th>
                  <th>Topology</th>
                  <th>Scope</th>
                  <th>Updated</th>
                  <th className="actions-col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((rule) => {
                  const isCurrent = draft.mode === 'edit' && draft.graphId === rule.graphId;
                  const isRuleOn = Boolean(rule.isLive || rule.active);
                  const isConfirmingDelete = confirmDeleteId === rule.graphId;

                  return (
                    <tr key={rule._id || rule.graphId} className={isCurrent ? 'row-selected' : ''}>
                      <td>
                        <div className="cell-strong">{rule.name}</div>
                        {rule.description && (
                          <div className="cell-muted">{rule.description}</div>
                        )}
                      </td>
                      <td>
                        <code className="code-tag">{rule.graphId}</code>
                      </td>
                      <td>
                        <StatusBadge
                          value={rule.isLive ? 'live' : rule.active ? 'active' : 'inactive'}
                        />
                        <div className="cell-muted" style={{ marginTop: 3 }}>
                          {rule.runtime?.executionCount ?? 0} exec · {rule.runtime?.alertCount ?? 0} alert
                        </div>
                      </td>
                      <td className="cell-muted">
                        {rule.nodes?.length ?? 0} nodes · {rule.edges?.length ?? 0} edges
                      </td>
                      <td className="cell-muted">
                        {rule.scope?.deviceId || 'all'} / {rule.scope?.deviceType || 'all'} /{' '}
                        {rule.scope?.location || 'all'}
                      </td>
                      <td className="cell-muted">{formatDateTime(rule.updatedAt)}</td>
                      <td>
                        <div className="row-actions row-actions-wrap">
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={() => handleOpenRule(rule.graphId)}
                            disabled={Boolean(busyAction)}
                          >
                            {isCurrent ? 'Loaded' : 'Open'}
                          </button>

                          {canToggleRules && (
                            isRuleOn ? (
                              <button
                                type="button"
                                className="btn btn-warning btn-xs"
                                disabled={Boolean(busyAction)}
                                onClick={async () => {
                                  clearFeedback();
                                  setBusyAction(`deact:${rule.graphId}`);
                                  try {
                                    await deactivateRule(rule.graphId);
                                    await loadRulesList({ silent: true });
                                    if (isCurrent) {
                                      const fresh = await fetchRuleByGraphId(rule.graphId);
                                      if (fresh?.data) applyLoadedRule(fresh.data);
                                    }
                                    onRulesMutated?.();
                                    setNotice({
                                      type: 'success',
                                      message: `Rule "${rule.graphId}" deactivated.`
                                    });
                                  } catch (err) {
                                    setApiError({
                                      message: err.message || 'Failed to deactivate rule.',
                                      details: err.errors || []
                                    });
                                  } finally {
                                    setBusyAction('');
                                  }
                                }}
                              >
                                Deactivate
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-success btn-xs"
                                disabled={Boolean(busyAction)}
                                onClick={async () => {
                                  clearFeedback();
                                  setBusyAction(`act:${rule.graphId}`);
                                  try {
                                    await activateRule(rule.graphId);
                                    await loadRulesList({ silent: true });
                                    if (isCurrent) {
                                      const fresh = await fetchRuleByGraphId(rule.graphId);
                                      if (fresh?.data) applyLoadedRule(fresh.data);
                                    }
                                    onRulesMutated?.();
                                    setNotice({
                                      type: 'success',
                                      message: `Rule "${rule.graphId}" activated.`
                                    });
                                  } catch (err) {
                                    setApiError({
                                      message: err.message || 'Failed to activate rule.',
                                      details: err.errors || []
                                    });
                                  } finally {
                                    setBusyAction('');
                                  }
                                }}
                              >
                                Activate
                              </button>
                            )
                          )}

                          {canDeleteRules && (
                            isConfirmingDelete ? (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-danger btn-xs"
                                  disabled={Boolean(busyAction)}
                                  onClick={() => handleDeleteRule(rule.graphId)}
                                >
                                  Confirm
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  disabled={Boolean(busyAction)}
                                  onClick={() => setConfirmDeleteId(null)}
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-danger-outline btn-xs"
                                disabled={Boolean(busyAction)}
                                onClick={() => setConfirmDeleteId(rule.graphId)}
                                title={`Delete ${rule.graphId}`}
                              >
                                <Trash2 size={13} />
                              </button>
                            )
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

export function RulesPage(props) {
  return (
    <ReactFlowProvider>
      <RulesWorkspace {...props} />
    </ReactFlowProvider>
  );
}

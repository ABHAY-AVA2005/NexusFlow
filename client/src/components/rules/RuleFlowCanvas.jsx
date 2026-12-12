import React, { useCallback, useMemo, useRef } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  EdgeChangeset,
  MiniMap,
  NodeChangeset,
  ReactFlow,
  addEdge,
  useReactFlow
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { RuleFlowNode } from './RuleFlowNode';

const NODE_TYPES = {
  source: RuleFlowNode,
  math: RuleFlowNode,
  filter: RuleFlowNode,
  action: RuleFlowNode
};

function createsCycle(edges, source, target) {
  if (source === target) return true;
  const adj = new Map();
  for (const edge of edges) {
    if (!adj.has(edge.source)) adj.set(edge.source, []);
    adj.get(edge.source).push(edge.target);
  }
  const visited = new Set([target]);
  const queue = [target];
  while (queue.length > 0) {
    const curr = queue.shift();
    if (curr === source) return true;
    for (const nxt of adj.get(curr) || []) {
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return false;
}

export function RuleFlowCanvas({
  nodes,
  edges,
  readOnly,
  selectedNodeId,
  onNodesChangeRaw,
  onEdgesChangeRaw,
  onSelectNode,
  onSelectEditNode,
  onDeleteNode,
  onDropNewNode,
  onConnectionRejected
}) {
  const wrapperRef = useRef(null);
  const { screenToFlowPosition } = useReactFlow();

  const handleNodesChange = useCallback(
    (changes) => {
      const list = typeof changes.toArray === 'function' ? changes.toArray() : [];
      if (readOnly) {
        const safeChanges = list.filter((c) => c.type === 'select' || c.type === 'dimensions');
        if (safeChanges.length > 0) {
          const safeSet = new NodeChangeset(safeChanges);
          onNodesChangeRaw((nds) => safeSet.applyTo(nds), false);
        }
        return;
      }
      const isMutation = list.some((c) => c.type !== 'select' && c.type !== 'dimensions');
      onNodesChangeRaw((nds) => changes.applyTo(nds), isMutation);
    },
    [readOnly, onNodesChangeRaw]
  );

  const handleEdgesChange = useCallback(
    (changes) => {
      const list = typeof changes.toArray === 'function' ? changes.toArray() : [];
      if (readOnly) {
        const safeChanges = list.filter((c) => c.type === 'select');
        if (safeChanges.length > 0) {
          const safeSet = new EdgeChangeset(safeChanges);
          onEdgesChangeRaw((eds) => safeSet.applyTo(eds), false);
        }
        return;
      }
      const isMutation = list.some((c) => c.type !== 'select');
      onEdgesChangeRaw((eds) => changes.applyTo(eds), isMutation);
    },
    [readOnly, onEdgesChangeRaw]
  );

  const isValidConnection = useCallback(
    (connection) => {
      if (readOnly) return false;
      if (!connection.source || !connection.target) return false;
      if (connection.source === connection.target) return false;
      const targetNode = nodes.find((n) => n.id === connection.target);
      if (targetNode?.type === 'source') return false;
      const duplicate = edges.some(
        (e) => e.source === connection.source && e.target === connection.target
      );
      if (duplicate) return false;
      if (createsCycle(edges, connection.source, connection.target)) return false;
      return true;
    },
    [readOnly, nodes, edges]
  );

  const handleConnect = useCallback(
    (connection) => {
      if (readOnly) return;

      const targetNode = nodes.find((n) => n.id === connection.target);
      if (connection.source === connection.target) {
        onConnectionRejected?.('A node cannot connect to itself.');
        return;
      }
      if (targetNode?.type === 'source') {
        onConnectionRejected?.('Source nodes cannot accept incoming connections.');
        return;
      }
      if (edges.some((e) => e.source === connection.source && e.target === connection.target)) {
        onConnectionRejected?.('Those two nodes are already connected.');
        return;
      }
      if (createsCycle(edges, connection.source, connection.target)) {
        onConnectionRejected?.('Connection rejected because it creates a circular loop.');
        return;
      }

      onEdgesChangeRaw(
        (eds) =>
          addEdge(
            {
              ...connection,
              id: `edge-${connection.source}-${connection.target}-${Date.now()}`,
              type: 'smoothstep',
              animated: true
            },
            eds
          ),
        true
      );
    },
    [readOnly, nodes, edges, onEdgesChangeRaw, onConnectionRejected]
  );

  const handleDragOver = useCallback(
    (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = readOnly ? 'none' : 'move';
    },
    [readOnly]
  );

  const handleDrop = useCallback(
    (event) => {
      event.preventDefault();
      if (readOnly) return;

      const nodeType = event.dataTransfer.getData('application/nexusflow-node-type');
      if (!nodeType) return;

      const position = screenToFlowPosition({
        x: event.clientX,
        y: event.clientY
      });

      onDropNewNode?.(nodeType, position);
    },
    [readOnly, screenToFlowPosition, onDropNewNode]
  );

  const decoratedNodes = useMemo(
    () =>
      nodes.map((node) => ({
        ...node,
        selected: node.id === selectedNodeId || node.selected,
        data: {
          ...node.data,
          readOnly,
          onSelectEdit: onSelectEditNode,
          onDeleteNode
        }
      })),
    [nodes, selectedNodeId, readOnly, onSelectEditNode, onDeleteNode]
  );

  return (
    <div className="rf-canvas-wrapper" ref={wrapperRef}>
      <ReactFlow
        nodes={decoratedNodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onNodesChange={handleNodesChange}
        onEdgesChange={handleEdgesChange}
        onConnect={handleConnect}
        isValidConnection={isValidConnection}
        onNodeClick={(_, node) => onSelectNode?.(node.id)}
        onPaneClick={() => onSelectNode?.(null)}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        nodesDraggable={!readOnly}
        nodesConnectable={!readOnly}
        elementsSelectable
        deleteKeyCode={readOnly ? null : ['Backspace', 'Delete']}
        fitView
        fitViewOptions={{ padding: 0.25 }}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="#cbd5e1" />
        <Controls showInteractive={!readOnly} />
        <MiniMap
          position="top-right"
          pannable
          zoomable
          style={{ width: 128, height: 84 }}
          nodeColor={(node) => {
            if (node.type === 'source') return '#0284c7';
            if (node.type === 'math') return '#7c3aed';
            if (node.type === 'filter') return '#d97706';
            if (node.type === 'action') return '#dc2626';
            return '#64748b';
          }}
        />
      </ReactFlow>
    </div>
  );
}

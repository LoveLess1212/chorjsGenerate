import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  Artifact,
  Association,
  BaseElement,
  BPMNDiagram,
  BPMNEdge,
  BPMNModdle,
  BPMNShape,
  BpmnModdle,
  Choreography,
  ChoreographyTask,
  Definitions,
  ElementTypes,
  FlowElement,
  FlowNode,
  Message,
  MessageFlow,
  Participant,
  ParticipantBandKind,
  SequenceFlow,
  TextAnnotation
} from 'bpmn-moddle';
import { layoutProcess } from 'bpmn-auto-layout';
import {
  SemanticChoreographySchema,
  SemanticChoreographySpec,
  SemanticStep
} from './ai/semantic-choreo-schema';

type Bounds = { x: number; y: number; width: number; height: number };
type Waypoint = { x: number; y: number };

type LaneGraph = {
  nodes: FlowNode[];
  flows: SequenceFlow[];
};

type LaneLayoutResult = {
  shapes: Map<string, Bounds>;
  edges: Map<string, Waypoint[]>;
};

const SCALE_X = 1.35;
const SCALE_Y = 1.45;
const TASK_WIDTH = 150;
const TASK_HEIGHT_2P = 100;
const TASK_HEIGHT_3P = 120;
const PARTICIPANT_BAND_HEIGHT = 20;
const ANNOTATION_WIDTH = 210;
const ANNOTATION_HEIGHT = 60;
const ANNOTATION_GAP = 45;
const LANE_VERTICAL_GAP = 150;
const INITIAL_TOP_MARGIN = 120;

function sanitizeId(raw: string | null | undefined, fallback: string): string {
  const cleaned = String(raw || fallback).replace(/[^A-Za-z0-9_.-]/g, '_');
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

function boxesOverlap(a: Bounds, b: Bounds, padding = 10): boolean {
  return (
    a.x < b.x + b.width + padding &&
    a.x + a.width + padding > b.x &&
    a.y < b.y + b.height + padding &&
    a.y + a.height + padding > b.y
  );
}

function snapEndpointToBounds(endpoint: Waypoint, neighbor: Waypoint, bounds: Bounds): Waypoint {
  const dx = endpoint.x - neighbor.x;
  const dy = endpoint.y - neighbor.y;
  const cx = Math.round(bounds.x + bounds.width / 2);
  const cy = Math.round(bounds.y + bounds.height / 2);

  if (Math.abs(dx) >= Math.abs(dy)) {
    // Horizontal approach
    return {
      x: dx > 0 ? Math.round(bounds.x) : Math.round(bounds.x + bounds.width),
      y: Math.min(Math.max(Math.round(endpoint.y), Math.round(bounds.y)), Math.round(bounds.y + bounds.height))
    };
  }
  // Vertical approach
  return {
    x: Math.min(Math.max(Math.round(endpoint.x), Math.round(bounds.x)), Math.round(bounds.x + bounds.width)),
    y: dy > 0 ? Math.round(bounds.y) : Math.round(bounds.y + bounds.height)
  };
}

/**
 * Builds the semantic BPMN 2.0 Choreography model via bpmn-moddle and
 * delegates layout to bpmn-auto-layout (per lane) with choreography-aware
 * sizing, 2P/3P participant bands, and collision-free annotations.
 */
export async function buildChoreographyDefinitions(
  rawSpec: SemanticChoreographySpec,
  moddle: BPMNModdle = new BpmnModdle()
): Promise<Definitions> {
  const spec = SemanticChoreographySchema.parse(rawSpec);

  const create = <K extends keyof ElementTypes>(
    type: K,
    attrs: Record<string, unknown> = {}
  ): ElementTypes[K] => moddle.create(type, attrs);

  let idSeq = 0;
  const nextId = (prefix: string) => `${prefix}_${++idSeq}`;

  // 1. Participants
  const participantMap = new Map<string, Participant>();
  const participants: Participant[] = spec.participants.map((p, idx) => {
    const id = sanitizeId(p.id, `Participant_${idx + 1}`);
    const participant = create('bpmn:Participant', { id, name: p.name || id });
    participantMap.set(p.id, participant);
    participantMap.set(id, participant);
    participantMap.set(p.name, participant);
    return participant;
  });

  const resolveParticipant = (ref: string): Participant => {
    const found = participantMap.get(ref) || participantMap.get(sanitizeId(ref, ''));
    if (!found) {
      throw new Error(`Unknown participant reference: ${ref}`);
    }
    return found;
  };

  // 2. Semantic model (zero coordinates)
  const messages: Message[] = [];
  const messageFlows: MessageFlow[] = [];
  const annotations: TextAnnotation[] = [];
  const associations: Association[] = [];
  const flowElements: FlowElement[] = [];
  const laneGraphs: LaneGraph[] = [];

  const addFlow = (lane: LaneGraph, sourceRef: FlowNode, targetRef: FlowNode, name?: string): SequenceFlow => {
    const flow = create('bpmn:SequenceFlow', {
      id: nextId('SequenceFlow'),
      name: name || undefined,
      sourceRef,
      targetRef
    });
    sourceRef.outgoing = [...(sourceRef.outgoing ?? []), flow];
    targetRef.incoming = [...(targetRef.incoming ?? []), flow];
    flowElements.push(flow);
    lane.flows.push(flow);
    return flow;
  };

  const addAnnotation = (targetNode: FlowNode, text: string | null | undefined) => {
    if (!text) return;
    const annotation = create('bpmn:TextAnnotation', {
      id: nextId('TextAnnotation'),
      text
    });
    const association = create('bpmn:Association', {
      id: nextId('Association'),
      sourceRef: targetNode,
      targetRef: annotation
    });
    annotations.push(annotation);
    associations.push(association);
  };

  const addCascade = (
    lane: LaneGraph,
    steps: SemanticStep[],
    unfulfilledLabel: string | null | undefined,
    entrySource: FlowNode,
    entryLabel?: string
  ) => {
    let prevNode = entrySource;

    steps.forEach((step, idx) => {
      const initiator = resolveParticipant(step.initiator);
      const recipients = step.recipients.map(resolveParticipant);

      if (recipients.length < 1 || recipients.length > 2) {
        throw new Error(`Step "${step.taskName}" must have 1 or 2 recipients, got ${recipients.length}`);
      }

      const is3P = recipients.length === 2;
      const taskMessageFlows = recipients.map(recipient => {
        const message = create('bpmn:Message', { id: nextId('Message') });
        const messageFlow = create('bpmn:MessageFlow', {
          id: nextId('MessageFlow'),
          sourceRef: initiator,
          targetRef: recipient,
          messageRef: message
        });
        messages.push(message);
        messageFlows.push(messageFlow);
        return messageFlow;
      });

      const participantRef = is3P
        ? [recipients[0], recipients[1], initiator]
        : [initiator, recipients[0]];

      const task = create('bpmn:ChoreographyTask', {
        id: nextId('ChoreographyTask'),
        name: step.taskName,
        initiatingParticipantRef: initiator,
        participantRef,
        messageFlowRef: taskMessageFlows
      });
      flowElements.push(task);
      lane.nodes.push(task);

      addFlow(lane, prevNode, task, idx === 0 ? entryLabel : 'no');
      addAnnotation(task, step.annotation);

      const gateway = create('bpmn:ExclusiveGateway', {
        id: nextId('ExclusiveGateway'),
        name: step.checkQuestion || 'Remedy fulfilled?'
      });
      flowElements.push(gateway);
      lane.nodes.push(gateway);
      addFlow(lane, task, gateway);

      const termEnd = create('bpmn:EndEvent', {
        id: nextId('EndEvent_Fulfilled'),
        name: step.fulfilledLabel || 'Contract fulfilled',
        eventDefinitions: [
          create('bpmn:TerminateEventDefinition', { id: nextId('TerminateEventDefinition') })
        ]
      });
      flowElements.push(termEnd);
      lane.nodes.push(termEnd);
      addFlow(lane, gateway, termEnd, 'yes');

      prevNode = gateway;
    });

    const unfulfilledEnd = create('bpmn:EndEvent', {
      id: nextId('EndEvent_Unfulfilled'),
      name: unfulfilledLabel || 'Contract unfulfilled, affected party is uncompensated'
    });
    flowElements.push(unfulfilledEnd);
    lane.nodes.push(unfulfilledEnd);
    addFlow(lane, prevNode, unfulfilledEnd, 'no');
  };

  for (const laneSpec of spec.lanes) {
    const lane: LaneGraph = { nodes: [], flows: [] };
    laneGraphs.push(lane);

    const startEvent = create('bpmn:StartEvent', {
      id: nextId('StartEvent'),
      name: laneSpec.trigger,
      eventDefinitions: [
        create('bpmn:ConditionalEventDefinition', {
          id: nextId('ConditionalEventDefinition'),
          condition: create('bpmn:FormalExpression')
        })
      ]
    });
    flowElements.push(startEvent);
    lane.nodes.push(startEvent);
    addAnnotation(startEvent, laneSpec.triggerAnnotation);

    if (laneSpec.severitySplit && laneSpec.severitySplit.branches.length > 0) {
      const splitGateway = create('bpmn:ExclusiveGateway', {
        id: nextId('ExclusiveGateway_Split'),
        name: laneSpec.severitySplit.question || 'Severity condition?'
      });
      flowElements.push(splitGateway);
      lane.nodes.push(splitGateway);
      addFlow(lane, startEvent, splitGateway);

      for (const branch of laneSpec.severitySplit.branches) {
        addCascade(
          lane,
          branch.steps,
          branch.unfulfilledLabel || laneSpec.unfulfilledLabel,
          splitGateway,
          branch.label
        );
      }
    } else if (laneSpec.steps && laneSpec.steps.length > 0) {
      addCascade(lane, laneSpec.steps, laneSpec.unfulfilledLabel, startEvent);
    } else {
      throw new Error(`Lane "${laneSpec.trigger}" must have either steps[] or severitySplit.branches[]`);
    }
  }

  const choreoId = sanitizeId(spec.choreographyId, 'Choreography_1');
  const artifacts: Artifact[] = [...annotations, ...associations];
  const choreography: Choreography = create('bpmn:Choreography', {
    id: choreoId,
    name: spec.choreographyName,
    participants,
    messageFlows,
    artifacts,
    flowElements
  });

  // 3. Delegate layout to bpmn-auto-layout (per lane) and build DI
  const diagram = await buildAutoLayoutDiagram(
    moddle,
    choreography,
    laneGraphs,
    annotations,
    associations
  );

  return create('bpmn:Definitions', {
    id: '_defs',
    targetNamespace: 'http://bpmn.io/schema/bpmn',
    rootElements: [...messages, choreography],
    diagrams: [diagram]
  });
}

async function layoutLaneViaAutoLayout(moddle: BPMNModdle, lane: LaneGraph, laneIndex: number): Promise<LaneLayoutResult> {
  const mockNodeById = new Map<string, FlowNode>();
  const mockFlowElements: BaseElement[] = [];

  for (const node of lane.nodes) {
    const mockType = node.$type === 'bpmn:ChoreographyTask' ? 'bpmn:Task' : node.$type;
    const mockNode = moddle.create(mockType as keyof ElementTypes, {
      id: node.id,
      name: node.name
    }) as FlowNode;
    mockNodeById.set(node.id, mockNode);
    mockFlowElements.push(mockNode);
  }

  for (const flow of lane.flows) {
    const sourceRef = mockNodeById.get(flow.sourceRef.id);
    const targetRef = mockNodeById.get(flow.targetRef.id);
    if (!sourceRef || !targetRef) continue;

    const mockFlow = moddle.create('bpmn:SequenceFlow', {
      id: flow.id,
      name: flow.name,
      sourceRef,
      targetRef
    });
    sourceRef.outgoing = [...(sourceRef.outgoing ?? []), mockFlow];
    targetRef.incoming = [...(targetRef.incoming ?? []), mockFlow];
    mockFlowElements.push(mockFlow);
  }

  const mockProcess = moddle.create('bpmn:Process', {
    id: `MockProcess_Lane_${laneIndex + 1}`,
    flowElements: mockFlowElements
  });
  const mockDefs = moddle.create('bpmn:Definitions', {
    id: `MockDefinitions_Lane_${laneIndex + 1}`,
    targetNamespace: 'http://bpmn.io/schema/bpmn',
    rootElements: [mockProcess]
  });

  const { xml: mockXml } = await moddle.toXML(mockDefs, { format: true });
  const laidOutXml = await layoutProcess(mockXml);
  const { rootElement } = await moddle.fromXML(laidOutXml);
  const root = rootElement as any;

  const shapes = new Map<string, Bounds>();
  const edges = new Map<string, Waypoint[]>();

  root.diagrams?.forEach((diagram: any) => {
    diagram.plane?.planeElement?.forEach((element: any) => {
      const id = element.bpmnElement?.id;
      if (!id) return;

      if (element.$type === 'bpmndi:BPMNShape' && element.bounds) {
        shapes.set(id, {
          x: element.bounds.x,
          y: element.bounds.y,
          width: element.bounds.width,
          height: element.bounds.height
        });
      }

      if (element.$type === 'bpmndi:BPMNEdge' && element.waypoint) {
        edges.set(
          id,
          element.waypoint.map((pt: any) => ({ x: pt.x, y: pt.y }))
        );
      }
    });
  });

  return { shapes, edges };
}

async function buildAutoLayoutDiagram(
  moddle: BPMNModdle,
  choreography: Choreography,
  laneGraphs: LaneGraph[],
  annotations: TextAnnotation[],
  associations: Association[]
): Promise<BPMNDiagram> {
  const planeElements: (BPMNShape | BPMNEdge)[] = [];
  const shapeByElement = new Map<BaseElement, BPMNShape>();
  const placedNonBandBounds: Bounds[] = [];

  let currentTopY = INITIAL_TOP_MARGIN;

  for (let laneIdx = 0; laneIdx < laneGraphs.length; laneIdx++) {
    const lane = laneGraphs[laneIdx];
    const rawLayout = await layoutLaneViaAutoLayout(moddle, lane, laneIdx);

    // Compute scaled bounds per node (keeping choreography task 2P/3P dimensions)
    const scaledBoundsById = new Map<string, Bounds>();
    let laneMinY = Number.POSITIVE_INFINITY;

    for (const node of lane.nodes) {
      const raw = rawLayout.shapes.get(node.id);
      if (!raw) {
        throw new Error(`bpmn-auto-layout did not return bounds for ${node.id}`);
      }

      const centerX = (raw.x + raw.width / 2) * SCALE_X;
      const centerY = (raw.y + raw.height / 2) * SCALE_Y;

      let width = raw.width;
      let height = raw.height;
      if (node.$type === 'bpmn:ChoreographyTask') {
        const task = node as ChoreographyTask;
        const is3P = (task.participantRef?.length ?? 2) >= 3;
        width = TASK_WIDTH;
        height = is3P ? TASK_HEIGHT_3P : TASK_HEIGHT_2P;
      }

      const bounds: Bounds = {
        x: Math.round(centerX - width / 2),
        y: Math.round(centerY - height / 2),
        width,
        height
      };
      scaledBoundsById.set(node.id, bounds);
      laneMinY = Math.min(laneMinY, bounds.y);
    }

    const offsetY = Math.round(currentTopY - laneMinY);
    let laneMaxY = currentTopY;

    // Emit node shapes and participant bands
    for (const node of lane.nodes) {
      const b = scaledBoundsById.get(node.id)!;
      const shifted: Bounds = { x: b.x, y: b.y + offsetY, width: b.width, height: b.height };
      scaledBoundsById.set(node.id, shifted);
      laneMaxY = Math.max(laneMaxY, shifted.y + shifted.height);

      const isGateway = node.$type === 'bpmn:ExclusiveGateway';
      const shape = moddle.create('bpmndi:BPMNShape', {
        id: `${node.id}_di`,
        bpmnElement: node,
        isMarkerVisible: isGateway || undefined,
        bounds: moddle.create('dc:Bounds', shifted)
      });
      shapeByElement.set(node, shape);
      placedNonBandBounds.push(shifted);
      planeElements.push(shape);

      if (node.$type === 'bpmn:ChoreographyTask') {
        planeElements.push(...createParticipantBandShapes(moddle, node as ChoreographyTask, shape));
      }
    }

    // Emit sequence flow edges using bpmn-auto-layout's orthogonal waypoints
    for (const flow of lane.flows) {
      const rawWaypoints = rawLayout.edges.get(flow.id);
      const srcBounds = scaledBoundsById.get(flow.sourceRef.id);
      const tgtBounds = scaledBoundsById.get(flow.targetRef.id);
      if (!rawWaypoints || rawWaypoints.length < 2 || !srcBounds || !tgtBounds) {
        throw new Error(`bpmn-auto-layout did not return waypoints for ${flow.id}`);
      }

      const waypoints: Waypoint[] = rawWaypoints.map(pt => ({
        x: Math.round(pt.x * SCALE_X),
        y: Math.round(pt.y * SCALE_Y + offsetY)
      }));

      // Snap first and last waypoints cleanly to resized node boundaries
      waypoints[0] = snapEndpointToBounds(waypoints[0], waypoints[1], srcBounds);
      waypoints[waypoints.length - 1] = snapEndpointToBounds(
        waypoints[waypoints.length - 1],
        waypoints[waypoints.length - 2],
        tgtBounds
      );

      planeElements.push(
        moddle.create('bpmndi:BPMNEdge', {
          id: `${flow.id}_di`,
          bpmnElement: flow,
          waypoint: waypoints.map(wp => moddle.create('dc:Point', wp))
        })
      );
    }

    currentTopY = laneMaxY + LANE_VERTICAL_GAP;
  }

  // Place annotations above their source shapes without colliding with any placed shape
  for (const annotation of annotations) {
    const association = associations.find(a => a.targetRef === annotation);
    const sourceShape = association ? shapeByElement.get(association.sourceRef) : undefined;
    if (!association || !sourceShape) continue;

    const src = sourceShape.bounds;
    const anchorX = Math.round(src.x + src.width / 2);
    const candidate: Bounds = {
      x: Math.round(anchorX - ANNOTATION_WIDTH / 2),
      y: Math.round(src.y - ANNOTATION_GAP - ANNOTATION_HEIGHT),
      width: ANNOTATION_WIDTH,
      height: ANNOTATION_HEIGHT
    };

    while (placedNonBandBounds.some(existing => boxesOverlap(candidate, existing))) {
      candidate.y -= ANNOTATION_HEIGHT + 16;
    }

    const annotShape = moddle.create('bpmndi:BPMNShape', {
      id: `${annotation.id}_di`,
      bpmnElement: annotation,
      bounds: moddle.create('dc:Bounds', candidate)
    });
    shapeByElement.set(annotation, annotShape);
    placedNonBandBounds.push(candidate);
    planeElements.push(annotShape);

    planeElements.push(
      moddle.create('bpmndi:BPMNEdge', {
        id: `${association.id}_di`,
        bpmnElement: association,
        waypoint: [
          moddle.create('dc:Point', { x: anchorX, y: Math.round(src.y) }),
          moddle.create('dc:Point', { x: anchorX, y: Math.round(candidate.y + candidate.height) })
        ]
      })
    );
  }

  // Normalize all coordinates so nothing sits at negative x/y
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  for (const el of planeElements) {
    if (el.$type === 'bpmndi:BPMNShape') {
      const b = (el as BPMNShape).bounds;
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
    } else if (el.$type === 'bpmndi:BPMNEdge') {
      for (const wp of (el as BPMNEdge).waypoint ?? []) {
        minX = Math.min(minX, wp.x);
        minY = Math.min(minY, wp.y);
      }
    }
  }
  const shiftX = minX < 20 ? Math.round(20 - minX) : 0;
  const shiftY = minY < 20 ? Math.round(20 - minY) : 0;
  if (shiftX !== 0 || shiftY !== 0) {
    for (const el of planeElements) {
      if (el.$type === 'bpmndi:BPMNShape') {
        const b = (el as BPMNShape).bounds;
        b.x += shiftX;
        b.y += shiftY;
      } else if (el.$type === 'bpmndi:BPMNEdge') {
        for (const wp of (el as BPMNEdge).waypoint ?? []) {
          wp.x += shiftX;
          wp.y += shiftY;
        }
      }
    }
  }

  const plane = moddle.create('bpmndi:BPMNPlane', {
    id: 'BPMNPlane_1',
    bpmnElement: choreography,
    planeElement: planeElements
  });

  return moddle.create('bpmndi:BPMNDiagram', {
    id: 'BPMNDiagram_1',
    plane
  });
}

function createParticipantBandShapes(
  moddle: BPMNModdle,
  task: ChoreographyTask,
  taskShape: BPMNShape
): BPMNShape[] {
  const participants = task.participantRef ?? [];
  const { x, y, width, height } = taskShape.bounds;

  if (participants.length === 3) {
    // 3-participant chor-js layout: 2 non-initiating bands stacked on top, initiating on bottom
    const [topRec, midRec, initiator] = participants;
    const specs: { idSuffix: string; participant: Participant; kind: ParticipantBandKind; bandY: number }[] = [
      { idSuffix: 'BandTop', participant: topRec, kind: 'top_non_initiating', bandY: y },
      { idSuffix: 'BandMid', participant: midRec, kind: 'middle_non_initiating', bandY: y + PARTICIPANT_BAND_HEIGHT },
      {
        idSuffix: 'BandBot',
        participant: initiator,
        kind: 'bottom_initiating',
        bandY: y + height - PARTICIPANT_BAND_HEIGHT
      }
    ];
    return specs.map(s =>
      moddle.create('bpmndi:BPMNShape', {
        id: `${task.id}_${s.idSuffix}_di`,
        bpmnElement: s.participant,
        isMessageVisible: false,
        participantBandKind: s.kind,
        choreographyActivityShape: taskShape,
        bounds: moddle.create('dc:Bounds', { x, y: s.bandY, width, height: PARTICIPANT_BAND_HEIGHT })
      })
    );
  }

  return participants.map((participant, index) => {
    const isInitiating = participant === task.initiatingParticipantRef;
    const isTop = index === 0;
    const kind: ParticipantBandKind = isTop
      ? isInitiating
        ? 'top_initiating'
        : 'top_non_initiating'
      : isInitiating
        ? 'bottom_initiating'
        : 'bottom_non_initiating';

    return moddle.create('bpmndi:BPMNShape', {
      id: `${task.id}_${isTop ? 'BandTop' : 'BandBot'}_di`,
      bpmnElement: participant,
      isMessageVisible: false,
      participantBandKind: kind,
      choreographyActivityShape: taskShape,
      bounds: moddle.create('dc:Bounds', {
        x,
        y: isTop ? y : y + height - PARTICIPANT_BAND_HEIGHT,
        width,
        height: PARTICIPANT_BAND_HEIGHT
      })
    });
  });
}

/**
 * Compiles a SemanticChoreographySpec into a valid BPMN 2.0 Choreography XML
 * string using bpmn-moddle + bpmn-auto-layout.
 */
export async function buildChoreographyBpmn(
  rawSpec: SemanticChoreographySpec,
  moddle: BPMNModdle = new BpmnModdle()
): Promise<string> {
  const definitions = await buildChoreographyDefinitions(rawSpec, moddle);
  const { xml } = await moddle.toXML(definitions, { format: true });
  return xml;
}

export class SemanticToBpmnService {
  private readonly moddle = new BpmnModdle();

  buildDefinitions(spec: SemanticChoreographySpec): Promise<Definitions> {
    return buildChoreographyDefinitions(spec, this.moddle);
  }

  async generateXML(
    spec: SemanticChoreographySpec,
    outputPath?: string
  ): Promise<{ xml: string; filePath: string }> {
    const xml = await buildChoreographyBpmn(spec, this.moddle);
    const filePath = outputPath ?? (await this.defaultOutputPath(spec.choreographyName));
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, xml, 'utf8');
    return { xml, filePath };
  }

  private async defaultOutputPath(name: string): Promise<string> {
    const now = new Date();
    const folder = `${String(now.getDate()).padStart(2, '0')}${String(now.getMonth() + 1).padStart(2, '0')}${now.getFullYear()}`;
    const outputDirectory = path.join('resource', folder);
    await fs.mkdir(outputDirectory, { recursive: true });
    const entries = await fs.readdir(outputDirectory, { withFileTypes: true });
    const fileNumber = entries.filter(e => e.isFile()).length + 1;
    const prefix = String(fileNumber).padStart(3, '0');
    const slug =
      name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'choreography';
    return path.join(outputDirectory, `${prefix}-${slug}.bpmn`);
  }
}

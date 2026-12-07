import { ISO_AGENCY, MESSAGE_IDENTIFIER, REC24_LIST_ID, UNECE_AGENCY, toEdiDateTime } from './mig';
import { IftstaMessage, IftstaMessageSchema } from './model';
import { Segment, serialize } from './syntax';

/**
 * 報文 → IFTSTA 文字（MIG §2.2 的固定順序；單行）。模擬器（P2d-2）與 round-trip 測試共用。
 * Message to IFTSTA text (fixed MIG order, one line). Shared by the simulator and round-trip tests.
 */
export function iftstaSegments(input: IftstaMessage): Segment[] {
  const m = IftstaMessageSchema.parse(input);
  const body: Segment[] = [
    { tag: 'UNH', elements: [[m.messageRef], [...MESSAGE_IDENTIFIER]] },
    { tag: 'BGM', elements: [['77'], [m.documentNumber], ['9']] },
    { tag: 'DTM', elements: [['137', toEdiDateTime(m.issuedAt), '203']] },
    { tag: 'RFF', elements: [['CU', m.shipmentRef]] },
    { tag: 'RFF', elements: [['BN', m.bookingRef]] },
    { tag: 'NAD', elements: [['CA'], [m.carrierId]] },
    { tag: 'NAD', elements: [['CZ'], [m.consignorId]] },
    { tag: 'EQD', elements: [['CN'], [m.containerNumber], ['22G1', '', ISO_AGENCY], [], [], ['5']] },
    { tag: 'STS', elements: [['1'], [m.statusCode, REC24_LIST_ID, UNECE_AGENCY]] },
    { tag: 'LOC', elements: [['175'], [m.location, '', UNECE_AGENCY]] },
    { tag: 'DTM', elements: [['334', toEdiDateTime(m.eventAt), '203']] },
    { tag: 'TDT', elements: [['20'], [m.voyageNumber], ['1'], [], [], [], [], ['', '', '', m.vesselName]] },
  ];
  return [...body, { tag: 'UNT', elements: [[String(body.length + 1)], [m.messageRef]] }];
}

export function renderIftsta(m: IftstaMessage): string {
  return serialize(iftstaSegments(m));
}

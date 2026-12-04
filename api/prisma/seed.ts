import 'dotenv/config';
import { PrismaClient } from '../generated/prisma/index.js';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import bcrypt from 'bcryptjs';
import { SHIFTS } from '../../shared/workforce.js';
import { ROMAN_ROSTER, ROMAN_RAMPING, ROMAN_RAMPING_START } from './romanRoster.js';
import { seedTeamProdDemo } from './demoTeamProd.js';
import {
	randomInt,
	randomFrom,
	shuffle,
	cartonsPerPalletFor,
	julianDate,
	makePidGenerator,
	genCid,
} from './demoUtils.js';

const adapter = new PrismaMariaDb(process.env.DATABASE_URL!);
const prisma = new PrismaClient({ adapter });

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Returns a random Date within the last `daysBack` days (inclusive of today). */
function randomDate(daysBack: number): Date {
	return new Date(Date.now() - randomInt(0, daysBack) * 86_400_000);
}

/** Returns a random unit weight in lbs (0.10–25.00), 2 decimal places, as a string for Decimal insertion. */
function randomUnitWeight(): string {
	return (randomInt(10, 2500) / 100).toFixed(2);
}

/** Generates a random 8-digit Pallet ID, retrying on collision against pids already
 *  generated this run — safe only because this script holds all state in memory for a
 *  single execution. */
const genPid = makePidGenerator();

// Zone: standard 128-bin aisles
function getZone128(bin: number): number {
	if (bin <= 32) return 4;
	if (bin <= 64) return 3;
	if (bin <= 96) return 2;
	return 1;
}

// Zone: 192-bin, level-split XS overflow aisles (201/202/203/204)
function getZone192(bin: number): number {
	if (bin <= 48) return 4;
	if (bin <= 96) return 3;
	if (bin <= 144) return 2;
	return 1;
}

/**
 * CR/FD/BK/NR/NF aisle-numbering scheme: `aisle % 10` is a "pattern digit" (0-9) that
 * determines the aisle's build, identically across all five storage codes — only the
 * block prefix differs (CR 300-309, FD 310-319, BK 320-329, NR 100-109, NF 110-119).
 * Digits 8/9 are "split" aisles — odd and even bins have different builds *and*
 * different max levels within the same aisle, unlike every other digit (uniform across
 * both parities).
 */
const AISLE_BLOCKS: { code: string; start: number }[] = [
	{ code: 'CR', start: 300 },
	{ code: 'FD', start: 310 },
	{ code: 'BK', start: 320 },
	{ code: 'NR', start: 100 },
	{ code: 'NF', start: 110 },
];

/** Returns the CR/FD/BK/NR/NF storage code for a standard-range aisle (100-119, 300-329). */
function getBlockStorageCode(aisle: number): string {
	const block = AISLE_BLOCKS.find((b) => aisle >= b.start && aisle < b.start + 10);
	if (!block)
		throw new Error(`getBlockStorageCode: aisle ${aisle} isn't in a known CR/FD/BK/NR/NF block`);
	return block.code;
}

/** The 0-9 pattern digit — same meaning regardless of which storage code's block it's in. */
function patternDigit(aisle: number): number {
	return aisle % 10;
}

/** Highest physical level for a pattern-digit aisle — differs by bin parity for the
 *  split digits 8/9 only. */
function patternMaxLevel(digit: number, bin: number): number {
	const odd = bin % 2 === 1;
	switch (digit) {
		case 0:
		case 1:
			return 6;
		case 2:
		case 3:
			return 5;
		case 4:
			return 8;
		case 5:
			return 10;
		case 6:
			return 6;
		case 7:
			return 6;
		case 8:
			return odd ? 6 : 8;
		case 9:
			return odd ? 10 : 5;
		default:
			throw new Error(`patternMaxLevel: unexpected digit ${digit}`);
	}
}

/** LocationSize for a pattern-digit aisle at a given bin/level — see the Prod Functions
 *  table in the aisle-scheme design for the per-digit build (0/1 Medium, 2/3 Large, 4
 *  Small, 5 Half Small, 6 Medium/Small, 7 Large/Half Small, 8/9 odd-vs-even splits). */
function patternSize(digit: number, level: number, bin: number): string {
	const odd = bin % 2 === 1;
	switch (digit) {
		case 0:
		case 1:
			return 'M';
		case 2:
		case 3:
			return level === 1 ? 'M' : 'L';
		case 4:
			return level === 1 ? 'M' : 'S';
		case 5:
			return level === 1 ? 'M' : 'HS';
		case 6:
			if (level <= 3) return 'M';
			if (level <= 5) return 'S';
			return 'M'; // level 6
		case 7:
			if (level === 1) return 'M';
			if (level <= 3) return 'L';
			if (level <= 5) return 'HS';
			return 'M'; // level 6
		case 8:
			if (odd) return 'M'; // Odd side: Level 1-6 all Medium
			return level === 1 ? 'M' : 'S'; // Even side: Level 1 Medium, 2-8 Small
		case 9:
			if (odd) return level === 1 ? 'M' : 'HS'; // Odd side: Level 1 Medium, 2-10 Half Small
			return level === 1 ? 'M' : 'L'; // Even side: Level 1 Medium, 2-5 Large
		default:
			throw new Error(`patternSize: unexpected digit ${digit}`);
	}
}

/**
 * Aisles 730 (RF/RS) and 200 (BS) share this "folded" shape: Zones 2-4 (bins 1-96, 32
 * each) are the "regular" Level 1 Medium / 2-3 Large / 4 Small / 5 Half Small pattern;
 * Zone 1 (bins 97-192) is XS at 13 levels — corrected 2026-07-28, direct instruction
 * ("bins 1-32 should be zone 4, zone 1 should start at 97 and go to 192"), matching
 * `getZone128`'s own bin-ascending/zone-descending direction (low bins = Zone 4, high
 * bins = Zone 1) instead of the original (backwards) Zone-1-first ordering. Zone 1 has 3x
 * a normal zone's bin count since an XS location is 1/3 the width of a standard pallet
 * slot — same physical footprint, just split into thirds. 730 replaces where "330" would
 * otherwise have fallen next in the plain 3xx sequence (330 itself doesn't exist); 200 is
 * BS's own aisle, both real and displayed (unlike 730/330, BS isn't Restricted freight,
 * so it doesn't borrow that relabeling convention).
 */
function foldedZoneOf(bin: number): number {
	if (bin <= 32) return 4;
	if (bin <= 64) return 3;
	if (bin <= 96) return 2;
	return 1;
}
function foldedMaxLevel(bin: number): number {
	return foldedZoneOf(bin) === 1 ? 13 : 5;
}
function foldedSize(bin: number, level: number): string {
	if (foldedZoneOf(bin) === 1) return 'XS';
	if (level === 1) return 'M';
	if (level <= 3) return 'L';
	if (level === 4) return 'S';
	return 'HS'; // level 5
}

// ─── Lookup table data ────────────────────────────────────────────────────────

/** Location/pallet sizes — identical to the add_size_lookup_table migration's rows. */
const SIZES = [
	{ id: 'XS', desc: 'Extra Small (Hand Put)' },
	{ id: 'HS', desc: 'Half Small' },
	{ id: 'S', desc: 'Small' },
	{ id: 'M', desc: 'Medium' },
	{ id: 'L', desc: 'Large' },
];

const STORAGE_CODES = [
	{ id: 'CR', desc: 'Conveyable Reserve' },
	{ id: 'FD', desc: 'Conveyable Food' },
	{ id: 'BK', desc: 'Breakpack' },
	{ id: 'NR', desc: 'Non-Conveyable Reserve' },
	{ id: 'NF', desc: 'Non-Conveyable Food' },
	{ id: 'RF', desc: 'Restricted Food' },
	{ id: 'RS', desc: 'Restricted Reserve' },
	{ id: 'BS', desc: 'Security' },
	// Location Setup (#143) — per-location carve-out, never a zone setting.
	{ id: 'XO', desc: 'Not For Storage' },
];

const PACKING_ZONES = [
	{ id: 1, desc: 'HBA' },
	{ id: 2, desc: 'Kitchen and Dining' },
	{ id: 3, desc: 'Bath and Bedroom' },
	{ id: 4, desc: 'Home Decor' },
	{ id: 5, desc: 'Electronics' },
	{ id: 6, desc: 'Small Appliances' },
	{ id: 7, desc: 'Toys' },
	{ id: 8, desc: 'Games' },
	{ id: 9, desc: 'Security' },
	{ id: 10, desc: 'Food and Beverage' },
	{ id: 11, desc: 'Pets' },
	{ id: 12, desc: 'Sporting Goods' },
	{ id: 13, desc: 'Baby and Infant' },
	{ id: 14, desc: 'Kids Clothes' },
	{ id: 15, desc: 'Womens Clothes' },
	{ id: 16, desc: 'Mens Clothes' },
	{ id: 17, desc: 'Shoes' },
	{ id: 18, desc: 'Seasonal' },
];

// IRP Prod Functions goal rates, straight from DevNotes/DesignPrompts/IRP.md's Prod
// Functions table. BK/BKP have no real pull flow yet (permanently greyed in IRP this
// version) but are seeded anyway so future editing is additive, not a re-architecture.
const PROD_GOAL_EFFECTIVE_DATE = new Date('2026-01-01T00:00:00Z');
// Label printers (#168) — seed-only, like ProdGoal. Same list as the add_printer migration.
// RC02 is seeded inactive so the "inactive printer" path is exercisable.
const PRINTERS = [
	{ code: 'OCL0', name: 'Label Hut 0', active: true },
	{ code: 'OCL1', name: 'Label Hut 1', active: true },
	{ code: 'OCL2', name: 'Label Hut 2', active: true },
	{ code: 'OBP1', name: 'Backpack Label Hut 1', active: true },
	{ code: 'IM01', name: 'Inventory Manager Cage 1', active: true },
	{ code: 'IM02', name: 'Inventory Manager Cage 2', active: true },
	{ code: 'QA01', name: 'ICQA 1', active: true },
	{ code: 'RC01', name: 'Mobile Printer 1', active: true },
	{ code: 'RC02', name: 'Mobile Printer 2', active: false },
	{ code: 'A303', name: 'Aisle 303', active: true },
	{ code: 'A304', name: 'Aisle 304', active: true },
	{ code: 'R101', name: 'Door 101', active: true },
	{ code: 'ART1', name: 'ART Line 1', active: true },
	{ code: 'PS01', name: 'Inbound Problem Solver 1', active: true },
	{ code: 'DP01', name: 'Depal / Mezzanine 1', active: true },
	{ code: 'MBP1', name: 'Breakpack 1', active: true },
];

const PROD_GOALS = [
	{
		functionCode: 'CA',
		rate: 180,
		unit: 'cartons/hr',
		rate2: null,
		unit2: null,
		effectiveDate: PROD_GOAL_EFFECTIVE_DATE,
	},
	{
		functionCode: 'CF',
		rate: 180,
		unit: 'cartons/hr',
		rate2: null,
		unit2: null,
		effectiveDate: PROD_GOAL_EFFECTIVE_DATE,
	},
	{
		functionCode: 'FP',
		rate: 30,
		unit: 'pallets/hr',
		rate2: null,
		unit2: null,
		effectiveDate: PROD_GOAL_EFFECTIVE_DATE,
	},
	{
		functionCode: 'BKP',
		rate: 180,
		unit: 'cartons/hr',
		rate2: 200,
		unit2: 'ssps/hr',
		effectiveDate: PROD_GOAL_EFFECTIVE_DATE,
	},
	{
		functionCode: 'BK',
		rate: 60,
		unit: 'pallets/hr',
		rate2: 300,
		unit2: 'cartons/hr',
		effectiveDate: PROD_GOAL_EFFECTIVE_DATE,
	},
	{
		functionCode: 'RP',
		rate: 45,
		unit: 'puts/hr',
		rate2: null,
		unit2: null,
		effectiveDate: PROD_GOAL_EFFECTIVE_DATE,
	},
	{
		functionCode: 'HP',
		rate: 60,
		unit: 'locations/hr',
		rate2: null,
		unit2: null,
		effectiveDate: PROD_GOAL_EFFECTIVE_DATE,
	},
	// GPM and CON have no goal per spec — no ProdGoal row for them; IRP treats a missing
	// row as "no goal" the same way it treats BK/BKP as "no real data."
];

// Workstation groupings — which physical pick/put station owns which aisles (for later
// use by ELA/PRQ, and displayed on LII). CR/FD/BK/NR/NF's 01/02 split (first-5/last-5 by
// pattern digit) wasn't pinned down explicitly; this is a reasonable default, easy to
// re-seed differently later since it's just local demo data. BS01/OS01/RS01 aisle
// assignments were given directly.
const WORKSTATIONS: { id: string; name: string; aisles: number[] }[] = [
	{ id: 'CR01', name: 'Conveyable Reserve 01', aisles: [300, 301, 302, 303, 304] },
	{ id: 'CR02', name: 'Conveyable Reserve 02', aisles: [305, 306, 307, 308, 309] },
	{ id: 'FD01', name: 'Conveyable Food 01', aisles: [310, 311, 312, 313, 314] },
	{ id: 'FD02', name: 'Conveyable Food 02', aisles: [315, 316, 317, 318, 319] },
	{ id: 'BK01', name: 'Breakpack 01', aisles: [320, 321, 322, 323, 324] },
	{ id: 'BK02', name: 'Breakpack 02', aisles: [325, 326, 327, 328, 329] },
	{ id: 'NR01', name: 'Non-Conveyable Reserve 01', aisles: [100, 101, 102, 103, 104] },
	{ id: 'NR02', name: 'Non-Conveyable Reserve 02', aisles: [105, 106, 107, 108, 109] },
	{ id: 'NF01', name: 'Non-Conveyable Food 01', aisles: [110, 111, 112, 113, 114] },
	{ id: 'NF02', name: 'Non-Conveyable Food 02', aisles: [115, 116, 117, 118, 119] },
	{ id: 'BS01', name: 'Security', aisles: [200] },
	{ id: 'OS01', name: 'Overflow Storage (XS)', aisles: [201, 202, 203, 204] },
	{ id: 'RS01', name: 'Restricted', aisles: [730] },
];
const WORKSTATION_AISLES = WORKSTATIONS.flatMap((w) =>
	w.aisles.map((aisle) => ({ aisle, workstationId: w.id }))
);

const DEPARTMENTS = [
	{ id: 'INB', name: 'Inbound' },
	{ id: 'OUT', name: 'Outbound' },
	{ id: 'BKP', name: 'Packing' },
	{ id: 'WHS', name: 'Warehouse' },
	{ id: 'IQA', name: 'Inventory Control and Quality Assurance' },
	{ id: 'SEC', name: 'Security' },
];

// Reason codes (issue #84) — 10 department/role prefixes, 18 numbers shared across all of
// them, plus the two join tables that restrict specific numbers to specific prefixes
// (ReasonCodePrefixAllowance) and specific domains (ReasonCodeDomain). See
// DevNotes/DesignPrompts/ReasonCode-Design-Doc.md for the full design this seed data
// implements verbatim.
const REASON_CODE_PREFIXES: {
	letter: string;
	desc: string;
	departmentId?: string;
	minRole?: string;
}[] = [
	{ letter: 'N', desc: 'Inbound', departmentId: 'INB' },
	{ letter: 'W', desc: 'Warehouse', departmentId: 'WHS' },
	{ letter: 'O', desc: 'Outbound', departmentId: 'OUT' },
	{ letter: 'B', desc: 'Breakpack', departmentId: 'BKP' },
	{ letter: 'Q', desc: 'ICQA', departmentId: 'IQA' },
	{ letter: 'S', desc: 'Security', departmentId: 'SEC' },
	{ letter: 'I', desc: 'Inventory Manager', minRole: 'IM' },
	{ letter: 'L', desc: 'Lead', minRole: 'LEAD' },
	{ letter: 'M', desc: 'Manager', minRole: 'MANAGER' },
	{ letter: 'A', desc: 'Admin', minRole: 'ADMIN' },
];

// Adjust range (01-09) — valid for both HOLD and PALLET_ADJUST (a team member flags
// something via a Hold; ICQA performs the same-reasoned Pallet Adjust correction).
const ADJUST_REASON_CODES: { number: string; desc: string }[] = [
	{ number: '01', desc: 'Empty Location' },
	{ number: '02', desc: 'Incorrect Count' },
	{ number: '03', desc: 'VCP/SSP Issue' },
	{ number: '04', desc: 'Expiration Issue' },
	{ number: '05', desc: 'Other Inventory Issue' },
	{ number: '06', desc: 'Damage' },
	{ number: '07', desc: 'Quality Issue' },
	{ number: '08', desc: 'Incorrect DPCI' },
	{ number: '09', desc: 'Multiple DPCIs' },
];

// Hold-only range (70+), plus the two role-restricted specials (95/99).
const HOLD_ONLY_REASON_CODES: { number: string; desc: string }[] = [
	{ number: '70', desc: 'Blocked Location' },
	{ number: '71', desc: 'Tipped Pallet' },
	{ number: '72', desc: 'Beam Out' },
	{ number: '73', desc: 'Safety Concern' },
	{ number: '74', desc: 'Consolidation' },
	{ number: '75', desc: 'Label in Location' },
	{ number: '76', desc: 'Stray Carton' },
	{ number: '95', desc: 'Manager Reason' },
	{ number: '99', desc: 'System Admin' },
];

const REASON_CODES = [...ADJUST_REASON_CODES, ...HOLD_ONLY_REASON_CODES];

// Only the two restricted reasons get rows; every other number is available under every
// prefix (zero rows here = unrestricted).
const REASON_CODE_PREFIX_ALLOWANCES = [
	{ reasonCodeNumber: '95', prefixLetter: 'M' },
	{ reasonCodeNumber: '99', prefixLetter: 'A' },
];

const CII_DOMAINS = ['CONTAINER_CANCEL', 'OVERPACK_STATUS', 'STRAY_REASSIGN'] as const;

const REASON_CODE_DOMAINS = [
	...ADJUST_REASON_CODES.flatMap(({ number }) => [
		{ reasonCodeNumber: number, domain: 'HOLD' },
		{ reasonCodeNumber: number, domain: 'PALLET_ADJUST' },
	]),
	...HOLD_ONLY_REASON_CODES.map(({ number }) => ({ reasonCodeNumber: number, domain: 'HOLD' })),
	...REASON_CODES.flatMap(({ number }) =>
		CII_DOMAINS.map((domain) => ({ reasonCodeNumber: number, domain }))
	),
];

const STORES = [
	{ id: 2498, name: 'Cedar Falls' },
	{ id: 2351, name: 'Waterloo North' },
	{ id: 2352, name: 'Waterloo South' },
	{ id: 2413, name: 'Waverly' },
	{ id: 2618, name: 'La Porte City' },
	{ id: 2123, name: 'Reinbeck' },
	{ id: 2756, name: 'Dysart' },
	{ id: 2874, name: 'Independence' },
	{ id: 2345, name: 'Oelwein' },
	{ id: 2671, name: 'Iowa Falls' },
	{ id: 2234, name: 'Hampton' },
	{ id: 2688, name: 'Ackley' },
	{ id: 2901, name: 'Grundy Center' },
	{ id: 2567, name: 'Eldora' },
	{ id: 2432, name: 'Tama' },
	{ id: 2789, name: 'Charles City' },
	{ id: 2890, name: 'Marshalltown' },
	{ id: 2519, name: 'Mason City' },
	{ id: 2163, name: 'Cedar Rapids North' },
	{ id: 2164, name: 'Cedar Rapids South' },
];

// ─── Item data ────────────────────────────────────────────────────────────────

type ItemDef = {
	dept: number;
	class: number;
	item: number;
	upc: string;
	name: string;
	desc: string;
	descShort: string;
	retailPrice: number;
	cost: number;
	packingZoneCode: number;
	storageCode: string;
	conveyable: boolean;
};

const ITEMS: ItemDef[] = [
	// CR — Conveyable Reserve (25)
	{
		dept: 76,
		class: 1,
		item: 1,
		upc: '076010001000',
		name: 'HDMI Cable 6ft',
		desc: 'High-speed HDMI cable 6 foot, supports 4K resolution',
		descShort: 'HDMI Cable 6ft 4K',
		retailPrice: 9.99,
		cost: 3.5,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 76,
		class: 1,
		item: 2,
		upc: '076010002000',
		name: 'USB-C Charging Cable',
		desc: 'USB-C to USB-A charging cable, 6 foot, fast charge',
		descShort: 'USB-C Cable 6ft',
		retailPrice: 12.99,
		cost: 4.25,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 76,
		class: 1,
		item: 3,
		upc: '076010003000',
		name: 'Bluetooth Earbuds',
		desc: 'True wireless bluetooth earbuds with charging case, 24hr battery',
		descShort: 'BT Earbuds w/ Case',
		retailPrice: 29.99,
		cost: 11.0,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 76,
		class: 1,
		item: 4,
		upc: '076010004000',
		name: 'Phone Case 4-Pack Assorted',
		desc: 'Assorted phone cases mixed styles, 4 per inner pack',
		descShort: 'Phone Cases 4pk',
		retailPrice: 7.99,
		cost: 2.8,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 76,
		class: 1,
		item: 5,
		upc: '076010005000',
		name: 'Screen Protector 2-Pack',
		desc: 'Tempered glass screen protector, 2 per pack, universal fit',
		descShort: 'Screen Protector 2pk',
		retailPrice: 8.99,
		cost: 2.5,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 58,
		class: 1,
		item: 1,
		upc: '058010001000',
		name: 'Copy Paper 500 Sheet Ream',
		desc: 'Standard 20lb copy paper, 8.5x11, 500 sheets per ream, bright white',
		descShort: 'Copy Paper 500ct Ream',
		retailPrice: 9.49,
		cost: 4.1,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 58,
		class: 1,
		item: 2,
		upc: '058010002000',
		name: 'Ballpoint Pen 10-Pack',
		desc: 'Medium point ballpoint pens, black ink, 10 pack',
		descShort: 'Ballpoint Pen 10pk Blk',
		retailPrice: 4.99,
		cost: 1.5,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 58,
		class: 1,
		item: 3,
		upc: '058010003000',
		name: 'Sticky Notes 3x3 6-Pack',
		desc: 'Self-stick note pads, 3x3 inch, assorted neon colors, 6 pads per pack',
		descShort: 'Sticky Notes 3x3 6pk',
		retailPrice: 6.99,
		cost: 2.2,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 58,
		class: 1,
		item: 4,
		upc: '058010004000',
		name: 'Binder 3-Ring 1 Inch',
		desc: '1 inch 3-ring binder, white, holds up to 175 sheets',
		descShort: 'Binder 3-Ring 1in Wht',
		retailPrice: 3.49,
		cost: 1.2,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 58,
		class: 1,
		item: 5,
		upc: '058010005000',
		name: 'Highlighter 5-Pack',
		desc: 'Chisel tip highlighters, assorted colors, 5 per pack',
		descShort: 'Highlighters 5pk Asst',
		retailPrice: 4.49,
		cost: 1.4,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 65,
		class: 1,
		item: 1,
		upc: '065010001000',
		name: 'Yoga Mat 6mm',
		desc: 'Non-slip yoga mat, 6mm thickness, 68 inch length, includes carry strap',
		descShort: 'Yoga Mat 6mm Non-Slip',
		retailPrice: 19.99,
		cost: 7.5,
		packingZoneCode: 12,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 65,
		class: 1,
		item: 2,
		upc: '065010002000',
		name: 'Water Bottle 32oz Insulated',
		desc: 'Stainless steel insulated water bottle, 32oz, keeps cold 24hr',
		descShort: 'Water Bottle 32oz S/S',
		retailPrice: 24.99,
		cost: 9.0,
		packingZoneCode: 12,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 65,
		class: 1,
		item: 3,
		upc: '065010003000',
		name: 'Jump Rope Speed',
		desc: 'Adjustable speed jump rope, steel cable, comfortable grips',
		descShort: 'Jump Rope Speed Cable',
		retailPrice: 12.99,
		cost: 4.5,
		packingZoneCode: 12,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 65,
		class: 1,
		item: 4,
		upc: '065010004000',
		name: 'Resistance Bands Set 5pc',
		desc: 'Resistance exercise bands set, 5 resistance levels, latex free',
		descShort: 'Resistance Bands 5pc',
		retailPrice: 16.99,
		cost: 6.0,
		packingZoneCode: 12,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 65,
		class: 1,
		item: 5,
		upc: '065010005000',
		name: 'Foam Roller 12 Inch',
		desc: 'High density EVA foam roller for muscle recovery, 12 inch',
		descShort: 'Foam Roller 12in HD',
		retailPrice: 14.99,
		cost: 5.25,
		packingZoneCode: 12,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 86,
		class: 1,
		item: 1,
		upc: '086010001000',
		name: 'Extension Cord 6ft 3-Outlet',
		desc: '6 foot extension cord with 3 grounded outlets, 16 AWG',
		descShort: 'Extension Cord 6ft 3-Out',
		retailPrice: 8.99,
		cost: 3.1,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 86,
		class: 1,
		item: 2,
		upc: '086010002000',
		name: 'LED Light Bulb A19 4-Pack',
		desc: 'A19 LED light bulbs, 60W equivalent, soft white 2700K, 4 pack',
		descShort: 'LED Bulb A19 4pk 60W',
		retailPrice: 7.99,
		cost: 2.9,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 86,
		class: 1,
		item: 3,
		upc: '086010003000',
		name: 'AA Batteries 20-Pack',
		desc: 'Alkaline AA batteries, 20 count, 10-year shelf life',
		descShort: 'AA Batteries 20pk Alk',
		retailPrice: 13.99,
		cost: 5.5,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 86,
		class: 1,
		item: 4,
		upc: '086010004000',
		name: 'AAA Batteries 20-Pack',
		desc: 'Alkaline AAA batteries, 20 count, 10-year shelf life',
		descShort: 'AAA Batteries 20pk Alk',
		retailPrice: 12.99,
		cost: 5.0,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 86,
		class: 1,
		item: 5,
		upc: '086010005000',
		name: 'Picture Frame 8x10 Black',
		desc: 'Black wood picture frame, 8x10 inch, includes mat',
		descShort: 'Picture Frame 8x10 Blk',
		retailPrice: 9.99,
		cost: 3.5,
		packingZoneCode: 4,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 86,
		class: 1,
		item: 6,
		upc: '086010006000',
		name: 'Command Strips 16-Pack',
		desc: 'Damage-free picture hanging strips, medium, 16 pairs per pack',
		descShort: 'Command Strips Med 16pk',
		retailPrice: 9.99,
		cost: 3.75,
		packingZoneCode: 4,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 86,
		class: 1,
		item: 7,
		upc: '086010007000',
		name: 'Cable Management Sleeve',
		desc: 'Flexible neoprene cable organizer sleeve, 19 inch, black',
		descShort: 'Cable Sleeve 19in Blk',
		retailPrice: 7.49,
		cost: 2.6,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 86,
		class: 1,
		item: 8,
		upc: '086010008000',
		name: 'Surge Protector 6-Outlet',
		desc: '6-outlet surge protector, 1080 joules, 3-foot cord',
		descShort: 'Surge Protector 6-Out',
		retailPrice: 16.99,
		cost: 6.5,
		packingZoneCode: 5,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 86,
		class: 1,
		item: 9,
		upc: '086010009000',
		name: 'Duct Tape Heavy Duty',
		desc: 'Heavy duty duct tape, 1.88 in x 35 yd, silver',
		descShort: 'Duct Tape H/D Silver',
		retailPrice: 6.49,
		cost: 2.25,
		packingZoneCode: 4,
		storageCode: 'CR',
		conveyable: true,
	},
	{
		dept: 86,
		class: 1,
		item: 10,
		upc: '086010010000',
		name: 'Storage Bin 12qt Clear',
		desc: 'Clear plastic storage bin with snap lid, 12 quart',
		descShort: 'Storage Bin 12qt Clear',
		retailPrice: 5.99,
		cost: 2.1,
		packingZoneCode: 4,
		storageCode: 'CR',
		conveyable: true,
	},

	// FD — Conveyable Food (25)
	{
		dept: 51,
		class: 1,
		item: 1,
		upc: '051010001000',
		name: 'Pasta Penne 16oz',
		desc: 'Penne pasta, enriched semolina, 16 oz box',
		descShort: 'Pasta Penne 16oz',
		retailPrice: 1.89,
		cost: 0.75,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 51,
		class: 1,
		item: 2,
		upc: '051010002000',
		name: 'Pasta Rotini 16oz',
		desc: 'Rotini pasta, enriched semolina, 16 oz box',
		descShort: 'Pasta Rotini 16oz',
		retailPrice: 1.89,
		cost: 0.75,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 51,
		class: 1,
		item: 3,
		upc: '051010003000',
		name: 'Rice White Long Grain 5lb',
		desc: 'Long grain white rice, enriched, 5 lb bag',
		descShort: 'Rice White LG 5lb',
		retailPrice: 5.49,
		cost: 2.2,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 51,
		class: 1,
		item: 4,
		upc: '051010004000',
		name: 'Oatmeal Quick 42oz',
		desc: 'Quick oats, 42 oz canister, whole grain',
		descShort: 'Oatmeal Quick 42oz',
		retailPrice: 5.99,
		cost: 2.5,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 51,
		class: 1,
		item: 5,
		upc: '051010005000',
		name: 'Canned Chicken Broth 32oz',
		desc: 'Chicken broth, reduced sodium, 32 oz carton',
		descShort: 'Chicken Broth 32oz RS',
		retailPrice: 2.99,
		cost: 1.1,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 51,
		class: 1,
		item: 6,
		upc: '051010006000',
		name: 'Black Beans Canned 15oz',
		desc: 'Black beans, no salt added, 15 oz can',
		descShort: 'Black Beans 15oz NSA',
		retailPrice: 1.29,
		cost: 0.45,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 51,
		class: 1,
		item: 7,
		upc: '051010007000',
		name: 'Peanut Butter Creamy 40oz',
		desc: 'Creamy peanut butter, 40 oz, no stir',
		descShort: 'PB Creamy 40oz',
		retailPrice: 6.99,
		cost: 3.0,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 51,
		class: 1,
		item: 8,
		upc: '051010008000',
		name: 'Diced Tomatoes 14.5oz 4pk',
		desc: 'Diced tomatoes, no salt added, 14.5 oz, 4 can pack',
		descShort: 'Diced Tomatoes 4pk NSA',
		retailPrice: 5.49,
		cost: 2.2,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 51,
		class: 1,
		item: 9,
		upc: '051010009000',
		name: 'Chicken Noodle Soup 10.75oz',
		desc: 'Condensed chicken noodle soup, 10.75 oz can',
		descShort: 'Chk Noodle Soup 10.75oz',
		retailPrice: 1.29,
		cost: 0.48,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 51,
		class: 1,
		item: 10,
		upc: '051010010000',
		name: 'Corn Kernels 15.25oz 4pk',
		desc: 'Whole kernel corn, no salt added, 4 pack',
		descShort: 'Corn Kernels 4pk NSA',
		retailPrice: 4.49,
		cost: 1.75,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 52,
		class: 1,
		item: 1,
		upc: '052010001000',
		name: 'Potato Chips Original 8oz',
		desc: 'Original flavor potato chips, 8 oz bag',
		descShort: 'Potato Chips Orig 8oz',
		retailPrice: 4.29,
		cost: 1.7,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 52,
		class: 1,
		item: 2,
		upc: '052010002000',
		name: 'Granola Bars Oat Honey 8ct',
		desc: 'Oat and honey granola bars, 8 count box',
		descShort: 'Granola Bar O/H 8ct',
		retailPrice: 3.99,
		cost: 1.55,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 52,
		class: 1,
		item: 3,
		upc: '052010003000',
		name: 'Mixed Nuts 10oz',
		desc: 'Deluxe mixed nuts, lightly salted, 10 oz canister',
		descShort: 'Mixed Nuts 10oz Lgt Slt',
		retailPrice: 7.99,
		cost: 3.5,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 52,
		class: 1,
		item: 4,
		upc: '052010004000',
		name: 'Crackers Whole Grain 13.6oz',
		desc: 'Whole grain crackers, original, 13.6 oz box',
		descShort: 'Crackers WG Orig 13.6oz',
		retailPrice: 4.49,
		cost: 1.8,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 52,
		class: 1,
		item: 5,
		upc: '052010005000',
		name: 'Popcorn Microwave 6pk',
		desc: 'Butter microwave popcorn, 6 bags per box',
		descShort: 'Popcorn Micro Bttr 6pk',
		retailPrice: 3.99,
		cost: 1.5,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 52,
		class: 1,
		item: 6,
		upc: '052010006000',
		name: 'Trail Mix Classic 28oz',
		desc: 'Classic trail mix, raisins peanuts M&M style, 28 oz bag',
		descShort: 'Trail Mix Classic 28oz',
		retailPrice: 9.99,
		cost: 4.25,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 52,
		class: 1,
		item: 7,
		upc: '052010007000',
		name: 'Pretzels Twists 16oz',
		desc: 'Original pretzel twists, 16 oz bag, salted',
		descShort: 'Pretzels Twists 16oz',
		retailPrice: 3.49,
		cost: 1.3,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 52,
		class: 1,
		item: 8,
		upc: '052010008000',
		name: 'Chocolate Chip Cookies 13oz',
		desc: 'Chocolate chip cookies, 13 oz tray, soft baked',
		descShort: 'Choc Chip Cookies 13oz',
		retailPrice: 4.49,
		cost: 1.75,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 53,
		class: 1,
		item: 1,
		upc: '053010001000',
		name: 'Orange Juice 52oz',
		desc: 'Original orange juice, no pulp, 52 oz bottle',
		descShort: 'OJ No Pulp 52oz',
		retailPrice: 5.49,
		cost: 2.25,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 53,
		class: 1,
		item: 2,
		upc: '053010002000',
		name: 'Apple Juice 64oz',
		desc: '100% apple juice, from concentrate, 64 oz bottle',
		descShort: 'Apple Juice 64oz',
		retailPrice: 4.49,
		cost: 1.8,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 53,
		class: 1,
		item: 3,
		upc: '053010003000',
		name: 'Sports Drink 32oz 6pk',
		desc: 'Lemon-lime electrolyte sports drink, 32 oz, 6 pack',
		descShort: 'Sports Drink L/L 6pk',
		retailPrice: 8.99,
		cost: 3.75,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 53,
		class: 1,
		item: 4,
		upc: '053010004000',
		name: 'Sparkling Water 12pk Lime',
		desc: 'Lime sparkling water, unsweetened, 12 oz cans, 12 pack',
		descShort: 'Spk Water Lime 12pk',
		retailPrice: 5.99,
		cost: 2.5,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 53,
		class: 1,
		item: 5,
		upc: '053010005000',
		name: 'Coffee Ground Medium 30oz',
		desc: 'Medium roast ground coffee, 30.5 oz canister',
		descShort: 'Coffee Ground Med 30oz',
		retailPrice: 12.99,
		cost: 5.75,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 53,
		class: 1,
		item: 6,
		upc: '053010006000',
		name: 'Tea Bags Black 100ct',
		desc: 'Black tea bags, 100 count, individually wrapped',
		descShort: 'Tea Bags Blk 100ct',
		retailPrice: 6.49,
		cost: 2.6,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},
	{
		dept: 53,
		class: 1,
		item: 7,
		upc: '053010007000',
		name: 'Protein Shake Choc 4pk',
		desc: 'Chocolate protein shake, 30g protein, 11oz, 4 pack',
		descShort: 'Protein Shake Choc 4pk',
		retailPrice: 9.99,
		cost: 4.5,
		packingZoneCode: 10,
		storageCode: 'FD',
		conveyable: true,
	},

	// BK — Breakpack (22)
	{
		dept: 12,
		class: 1,
		item: 1,
		upc: '012010001000',
		name: 'Shampoo Daily Moisture 12oz',
		desc: 'Daily moisture shampoo for normal hair, 12 oz bottle',
		descShort: 'Shampoo Daily Moist 12oz',
		retailPrice: 6.99,
		cost: 2.8,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 12,
		class: 1,
		item: 2,
		upc: '012010002000',
		name: 'Conditioner Daily Moisture 12oz',
		desc: 'Daily moisture conditioner for normal hair, 12 oz bottle',
		descShort: 'Conditioner Daily 12oz',
		retailPrice: 6.99,
		cost: 2.8,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 12,
		class: 1,
		item: 3,
		upc: '012010003000',
		name: 'Body Wash Refreshing 16oz',
		desc: 'Refreshing body wash, ocean breeze scent, 16 oz',
		descShort: 'Body Wash Refrshing 16oz',
		retailPrice: 5.49,
		cost: 2.1,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 12,
		class: 1,
		item: 4,
		upc: '012010004000',
		name: 'Deodorant Stick 2.6oz',
		desc: 'Antiperspirant deodorant stick, cool sport, 2.6 oz',
		descShort: 'Deodorant Stick 2.6oz',
		retailPrice: 4.49,
		cost: 1.75,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 12,
		class: 1,
		item: 5,
		upc: '012010005000',
		name: 'Toothpaste Whitening 6oz',
		desc: 'Whitening toothpaste with fluoride, cool mint, 6 oz',
		descShort: 'Toothpaste White 6oz',
		retailPrice: 4.99,
		cost: 1.9,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 12,
		class: 1,
		item: 6,
		upc: '012010006000',
		name: 'Toothbrush Soft 3-Pack',
		desc: 'Soft bristle toothbrush, 3 per pack, assorted colors',
		descShort: 'Toothbrush Soft 3pk',
		retailPrice: 5.99,
		cost: 2.2,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 12,
		class: 1,
		item: 7,
		upc: '012010007000',
		name: 'Facial Moisturizer SPF 15 4oz',
		desc: 'Daily facial moisturizer with SPF 15, 4 oz',
		descShort: 'Facial Moist SPF15 4oz',
		retailPrice: 10.99,
		cost: 4.25,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 12,
		class: 1,
		item: 8,
		upc: '012010008000',
		name: 'Hand Lotion Unscented 8oz',
		desc: 'Fragrance-free hand lotion, non-greasy, 8 oz pump',
		descShort: 'Hand Lotion Unscnt 8oz',
		retailPrice: 5.99,
		cost: 2.25,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 12,
		class: 1,
		item: 9,
		upc: '012010009000',
		name: 'Razor Disposable 5-Pack',
		desc: '5-blade disposable razors, comfort strip, 5 per pack',
		descShort: 'Razor Disposable 5pk',
		retailPrice: 8.99,
		cost: 3.5,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 12,
		class: 1,
		item: 10,
		upc: '012010010000',
		name: 'Sunscreen SPF 50 5oz',
		desc: 'Broad spectrum SPF 50 sunscreen lotion, water resistant, 5 oz',
		descShort: 'Sunscreen SPF50 5oz',
		retailPrice: 9.99,
		cost: 4.0,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 1,
		upc: '013010001000',
		name: 'Mascara Black Lengthening',
		desc: 'Lengthening mascara, washable, black, 0.27 oz',
		descShort: 'Mascara Lngthng Blk',
		retailPrice: 8.99,
		cost: 3.25,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 2,
		upc: '013010002000',
		name: 'Foundation Liquid Medium 1oz',
		desc: 'Liquid foundation, medium coverage, natural finish, shade medium',
		descShort: 'Foundation Liquid Med',
		retailPrice: 10.99,
		cost: 4.0,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 3,
		upc: '013010003000',
		name: 'Eyeshadow Palette 12-Pan',
		desc: '12-pan eyeshadow palette, neutral tones, matte and shimmer',
		descShort: 'Eyeshadow Palette 12pan',
		retailPrice: 12.99,
		cost: 5.0,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 4,
		upc: '013010004000',
		name: 'Lipstick Satin Finish',
		desc: 'Satin finish lipstick, high pigment, assorted shades',
		descShort: 'Lipstick Satin Asstd',
		retailPrice: 7.99,
		cost: 2.8,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 5,
		upc: '013010005000',
		name: 'Blush Powder 0.39oz',
		desc: 'Buildable powder blush, natural flush finish, 0.39 oz',
		descShort: 'Blush Powder 0.39oz',
		retailPrice: 9.49,
		cost: 3.5,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 6,
		upc: '013010006000',
		name: 'Nail Polish Assorted 0.5oz',
		desc: 'Nail polish, high shine finish, 0.5 oz, assorted colors',
		descShort: 'Nail Polish 0.5oz Asst',
		retailPrice: 3.49,
		cost: 1.1,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 7,
		upc: '013010007000',
		name: 'Makeup Remover Wipes 25ct',
		desc: 'Gentle makeup remover cleansing cloths, 25 count',
		descShort: 'MU Remover Wipes 25ct',
		retailPrice: 4.99,
		cost: 1.8,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 8,
		upc: '013010008000',
		name: 'Setting Spray Matte 3.4oz',
		desc: 'Makeup setting spray, matte finish, long-lasting, 3.4 oz',
		descShort: 'Setting Spray Matte 3.4oz',
		retailPrice: 11.99,
		cost: 4.5,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 9,
		upc: '013010009000',
		name: 'Concealer Medium 0.23oz',
		desc: 'Full-coverage liquid concealer, shade medium, 0.23 oz',
		descShort: 'Concealer Med 0.23oz',
		retailPrice: 9.99,
		cost: 3.75,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 10,
		upc: '013010010000',
		name: 'Bronzer Powder 0.31oz',
		desc: 'Buildable bronzer powder, sun-kissed glow, 0.31 oz',
		descShort: 'Bronzer Powder 0.31oz',
		retailPrice: 10.49,
		cost: 3.9,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 11,
		upc: '013010011000',
		name: 'Makeup Sponge Blending 3pk',
		desc: 'Beauty blending sponge, latex free, 3 pack',
		descShort: 'Blending Sponge 3pk',
		retailPrice: 6.99,
		cost: 2.5,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},
	{
		dept: 13,
		class: 1,
		item: 12,
		upc: '013010012000',
		name: 'Eyeliner Pencil Black',
		desc: 'Waterproof eyeliner pencil, black, with smudge tip',
		descShort: 'Eyeliner Pencil Blk WP',
		retailPrice: 6.49,
		cost: 2.25,
		packingZoneCode: 1,
		storageCode: 'BK',
		conveyable: true,
	},

	// NR — Non-Conveyable Reserve (24)
	{
		dept: 21,
		class: 1,
		item: 1,
		upc: '021010001000',
		name: 'Bookshelf 5-Shelf Wood',
		desc: '5-shelf bookcase, espresso finish, 71 inch height, assembly required',
		descShort: 'Bookshelf 5-Shelf 71in',
		retailPrice: 79.99,
		cost: 32.0,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 21,
		class: 1,
		item: 2,
		upc: '021010002000',
		name: 'TV Stand 55in Black',
		desc: 'Entertainment center TV stand, fits up to 55 inch TV, black',
		descShort: 'TV Stand 55in Blk',
		retailPrice: 89.99,
		cost: 36.0,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 21,
		class: 1,
		item: 3,
		upc: '021010003000',
		name: 'Coffee Table Rectangle',
		desc: 'Rectangle coffee table, dark walnut finish, lower shelf',
		descShort: 'Coffee Table Rect DW',
		retailPrice: 99.99,
		cost: 40.0,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 21,
		class: 1,
		item: 4,
		upc: '021010004000',
		name: 'Nightstand 2-Drawer',
		desc: '2-drawer nightstand, white, solid wood legs, small footprint',
		descShort: 'Nightstand 2-Drwr Wht',
		retailPrice: 59.99,
		cost: 24.0,
		packingZoneCode: 3,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 21,
		class: 1,
		item: 5,
		upc: '021010005000',
		name: 'Floor Lamp Arc Black',
		desc: 'Arc floor lamp, matte black, 3-way dimmer, includes bulb',
		descShort: 'Floor Lamp Arc Blk',
		retailPrice: 49.99,
		cost: 19.5,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 21,
		class: 1,
		item: 6,
		upc: '021010006000',
		name: 'Dresser 6-Drawer White',
		desc: '6-drawer dresser, white finish, metal handles, assembly required',
		descShort: 'Dresser 6-Drwr Wht',
		retailPrice: 149.99,
		cost: 60.0,
		packingZoneCode: 3,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 21,
		class: 1,
		item: 7,
		upc: '021010007000',
		name: 'Desk Writing 48in Oak',
		desc: '48 inch writing desk, medium oak finish, no drawers',
		descShort: 'Writing Desk 48in Oak',
		retailPrice: 119.99,
		cost: 48.0,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 21,
		class: 1,
		item: 8,
		upc: '021010008000',
		name: 'Accent Chair Barrel Gray',
		desc: 'Barrel accent chair, heathered gray upholstery, tapered legs',
		descShort: 'Accent Chair Barrel Gry',
		retailPrice: 179.99,
		cost: 72.0,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 22,
		class: 1,
		item: 1,
		upc: '022010001000',
		name: 'Storage Cube Organizer 6-Cube',
		desc: '6-cube organizer, espresso, each cube 12 inch square',
		descShort: 'Cube Organizer 6-Cube',
		retailPrice: 39.99,
		cost: 16.0,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 22,
		class: 1,
		item: 2,
		upc: '022010002000',
		name: 'Wardrobe Portable 48in',
		desc: 'Portable clothes wardrobe, 48 inch wide, non-woven cover',
		descShort: 'Wardrobe Portable 48in',
		retailPrice: 44.99,
		cost: 18.0,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 22,
		class: 1,
		item: 3,
		upc: '022010003000',
		name: 'Shoe Rack 3-Tier Metal',
		desc: '3-tier metal shoe rack, bronze finish, holds 18 pairs',
		descShort: 'Shoe Rack 3-Tier Metal',
		retailPrice: 29.99,
		cost: 11.5,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 22,
		class: 1,
		item: 4,
		upc: '022010004000',
		name: 'Under Bed Storage 2-Pack',
		desc: 'Under-bed rolling storage drawers, 2 pack, zippered',
		descShort: 'Under Bed Storage 2pk',
		retailPrice: 34.99,
		cost: 13.5,
		packingZoneCode: 3,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 22,
		class: 1,
		item: 5,
		upc: '022010005000',
		name: 'Laundry Hamper 2-Section',
		desc: '2-section laundry hamper, canvas, lights and darks',
		descShort: 'Laundry Hamper 2-Sect',
		retailPrice: 26.99,
		cost: 10.5,
		packingZoneCode: 3,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 22,
		class: 1,
		item: 6,
		upc: '022010006000',
		name: 'Tool Organizer Wall Mount',
		desc: 'Wall mount tool organizer, pegboard, 24x24 inch, hardware included',
		descShort: 'Tool Organizer WM 24x24',
		retailPrice: 29.99,
		cost: 11.0,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 22,
		class: 1,
		item: 7,
		upc: '022010007000',
		name: 'Garage Shelving 5-Tier',
		desc: '5-tier garage shelving unit, steel, 1000 lb capacity',
		descShort: 'Garage Shelving 5-Tier',
		retailPrice: 69.99,
		cost: 28.0,
		packingZoneCode: 4,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 23,
		class: 1,
		item: 1,
		upc: '023010001000',
		name: 'Outdoor Storage Deck Box 73gal',
		desc: 'Patio deck box, 73 gallon, lockable, weather resistant',
		descShort: 'Deck Box 73gal WR',
		retailPrice: 89.99,
		cost: 36.0,
		packingZoneCode: 18,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 23,
		class: 1,
		item: 2,
		upc: '023010002000',
		name: 'Christmas Tree Pre-Lit 6ft',
		desc: 'Pre-lit artificial Christmas tree, 6 foot, 250 LED lights',
		descShort: 'Xmas Tree Pre-Lit 6ft',
		retailPrice: 79.99,
		cost: 31.0,
		packingZoneCode: 18,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 23,
		class: 1,
		item: 3,
		upc: '023010003000',
		name: 'Outdoor Folding Chair 2pk',
		desc: 'Folding lawn chair, steel frame, armrests, 2 pack',
		descShort: 'Outdoor Chair Fold 2pk',
		retailPrice: 39.99,
		cost: 15.5,
		packingZoneCode: 18,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 23,
		class: 1,
		item: 4,
		upc: '023010004000',
		name: 'Patio Umbrella 9ft Tilt',
		desc: '9 foot tilting patio umbrella, polyester canopy, push button tilt',
		descShort: 'Patio Umbrella 9ft Tilt',
		retailPrice: 49.99,
		cost: 20.0,
		packingZoneCode: 18,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 23,
		class: 1,
		item: 5,
		upc: '023010005000',
		name: 'Snow Blower Single Stage 21in',
		desc: 'Single stage electric snow blower, 21 inch clearing width',
		descShort: 'Snow Blower 21in Elec',
		retailPrice: 199.99,
		cost: 80.0,
		packingZoneCode: 18,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 23,
		class: 1,
		item: 6,
		upc: '023010006000',
		name: 'Halloween Inflatable 6ft',
		desc: 'Halloween inflatable pumpkin ghost, 6 foot, LED lit',
		descShort: 'Halloween Inflatable 6ft',
		retailPrice: 39.99,
		cost: 15.0,
		packingZoneCode: 18,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 23,
		class: 1,
		item: 7,
		upc: '023010007000',
		name: 'Garden Hose 50ft',
		desc: 'Expandable garden hose, 50 foot, includes spray nozzle',
		descShort: 'Garden Hose 50ft Exp',
		retailPrice: 29.99,
		cost: 11.5,
		packingZoneCode: 18,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 23,
		class: 1,
		item: 8,
		upc: '023010008000',
		name: 'Lawn Mower Push Reel',
		desc: 'Push reel lawn mower, 18 inch cutting width, 7 blade',
		descShort: 'Lawn Mower Push Reel 18in',
		retailPrice: 119.99,
		cost: 47.0,
		packingZoneCode: 18,
		storageCode: 'NR',
		conveyable: false,
	},
	{
		dept: 23,
		class: 1,
		item: 9,
		upc: '023010009000',
		name: 'Fire Pit Portable 28in',
		desc: 'Portable steel fire pit, 28 inch diameter, with spark screen',
		descShort: 'Fire Pit Portable 28in',
		retailPrice: 59.99,
		cost: 24.0,
		packingZoneCode: 18,
		storageCode: 'NR',
		conveyable: false,
	},

	// NF — Non-Conveyable Food (22)
	{
		dept: 56,
		class: 1,
		item: 1,
		upc: '056010001000',
		name: 'Water 40pk 16.9oz',
		desc: 'Purified drinking water, 16.9 oz bottles, 40 pack',
		descShort: 'Water 16.9oz 40pk',
		retailPrice: 6.99,
		cost: 2.75,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 56,
		class: 1,
		item: 2,
		upc: '056010002000',
		name: 'Sparkling Water 24pk 12oz',
		desc: 'Original sparkling water, unsweetened, 12 oz cans, 24 pack',
		descShort: 'Spk Water Orig 24pk',
		retailPrice: 9.99,
		cost: 4.0,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 56,
		class: 1,
		item: 3,
		upc: '056010003000',
		name: 'Sports Drink 24pk 12oz',
		desc: 'Fruit punch electrolyte sports drink, 12 oz, 24 pack',
		descShort: 'Sports Drink FP 24pk',
		retailPrice: 14.99,
		cost: 6.25,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 56,
		class: 1,
		item: 4,
		upc: '056010004000',
		name: 'Soda Cola 24pk 12oz Cans',
		desc: 'Cola soda, 12 oz cans, 24 pack case',
		descShort: 'Cola Soda 24pk 12oz',
		retailPrice: 9.99,
		cost: 4.0,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 56,
		class: 1,
		item: 5,
		upc: '056010005000',
		name: 'Soda Lemon-Lime 24pk 12oz',
		desc: 'Lemon-lime soda, 12 oz cans, 24 pack case',
		descShort: 'L/L Soda 24pk 12oz',
		retailPrice: 9.99,
		cost: 4.0,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 56,
		class: 1,
		item: 6,
		upc: '056010006000',
		name: 'Energy Drink 24pk 16oz',
		desc: 'Original energy drink, 16 oz cans, 24 pack case',
		descShort: 'Energy Drink Orig 24pk',
		retailPrice: 29.99,
		cost: 13.0,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 56,
		class: 1,
		item: 7,
		upc: '056010007000',
		name: 'Juice Box Apple 40pk',
		desc: '100% apple juice, 6.75 oz juice boxes, 40 pack',
		descShort: 'Apple Juice Box 40pk',
		retailPrice: 11.99,
		cost: 5.0,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 56,
		class: 1,
		item: 8,
		upc: '056010008000',
		name: 'Coconut Water 12pk 11oz',
		desc: '100% natural coconut water, 11 oz, 12 pack',
		descShort: 'Coconut Water 12pk 11oz',
		retailPrice: 16.99,
		cost: 7.25,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 57,
		class: 1,
		item: 1,
		upc: '057010001000',
		name: 'Dog Food Dry Adult 40lb',
		desc: 'Adult dry dog food, chicken and rice recipe, 40 lb bag',
		descShort: 'Dog Food Dry Adult 40lb',
		retailPrice: 39.99,
		cost: 18.0,
		packingZoneCode: 11,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 57,
		class: 1,
		item: 2,
		upc: '057010002000',
		name: 'Cat Food Dry Indoor 18lb',
		desc: 'Indoor dry cat food, hairball control, 18 lb bag',
		descShort: 'Cat Food Dry Indor 18lb',
		retailPrice: 24.99,
		cost: 11.0,
		packingZoneCode: 11,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 57,
		class: 1,
		item: 3,
		upc: '057010003000',
		name: 'Dog Food Wet Beef 13oz 12pk',
		desc: 'Beef and gravy wet dog food, 13 oz cans, 12 pack',
		descShort: 'Dog Food Wet Beef 12pk',
		retailPrice: 18.99,
		cost: 8.5,
		packingZoneCode: 11,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 57,
		class: 1,
		item: 4,
		upc: '057010004000',
		name: 'Cat Litter Clumping 40lb',
		desc: 'Clumping cat litter, unscented, multi-cat formula, 40 lb',
		descShort: 'Cat Litter Clmp 40lb',
		retailPrice: 19.99,
		cost: 8.75,
		packingZoneCode: 11,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 57,
		class: 1,
		item: 5,
		upc: '057010005000',
		name: 'Dog Treats Training 30oz',
		desc: 'Soft training dog treats, chicken flavor, 30 oz bag',
		descShort: 'Dog Treats Train 30oz',
		retailPrice: 12.99,
		cost: 5.75,
		packingZoneCode: 11,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 57,
		class: 1,
		item: 6,
		upc: '057010006000',
		name: 'Bird Seed Sunflower 20lb',
		desc: 'Black oil sunflower bird seed, 20 lb bag, attracts most birds',
		descShort: 'Bird Seed Sunflower 20lb',
		retailPrice: 15.99,
		cost: 7.0,
		packingZoneCode: 11,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 57,
		class: 1,
		item: 7,
		upc: '057010007000',
		name: 'Fish Food Flakes 4.52oz',
		desc: 'Tropical fish flakes, color enhancing formula, 4.52 oz',
		descShort: 'Fish Food Flakes 4.52oz',
		retailPrice: 7.49,
		cost: 3.0,
		packingZoneCode: 11,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 51,
		class: 2,
		item: 1,
		upc: '051020001000',
		name: 'Paper Towels 8 Double Rolls',
		desc: 'Paper towels, 2-ply, select-a-size, 8 double rolls',
		descShort: 'Paper Towels 8 Dbl Rolls',
		retailPrice: 11.99,
		cost: 5.25,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 51,
		class: 2,
		item: 2,
		upc: '051020002000',
		name: 'Bath Tissue 18 Double Rolls',
		desc: 'Bathroom tissue, 2-ply, soft, 18 double rolls',
		descShort: 'Bath Tissue 18 Dbl Rolls',
		retailPrice: 14.99,
		cost: 6.5,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 51,
		class: 2,
		item: 3,
		upc: '051020003000',
		name: 'Laundry Detergent Liquid 128oz',
		desc: 'Original clean liquid laundry detergent, 128 oz, 64 loads',
		descShort: 'Laundry Det Liq 128oz',
		retailPrice: 13.99,
		cost: 6.0,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 51,
		class: 2,
		item: 4,
		upc: '051020004000',
		name: 'Dish Soap Original 90oz',
		desc: 'Original dish soap, cuts grease, 90 oz value size',
		descShort: 'Dish Soap Orig 90oz',
		retailPrice: 9.49,
		cost: 4.0,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 51,
		class: 2,
		item: 5,
		upc: '051020005000',
		name: 'All-Purpose Cleaner 32oz 2pk',
		desc: 'All-purpose cleaner, citrus scent, 32 oz spray, 2 pack',
		descShort: 'APC Citrus 32oz 2pk',
		retailPrice: 7.99,
		cost: 3.25,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 51,
		class: 2,
		item: 6,
		upc: '051020006000',
		name: 'Trash Bags 13gal 200ct',
		desc: 'Tall kitchen trash bags, 13 gallon, 200 count box',
		descShort: 'Trash Bags 13gal 200ct',
		retailPrice: 18.99,
		cost: 8.25,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},
	{
		dept: 51,
		class: 2,
		item: 7,
		upc: '051020007000',
		name: 'Zip Lock Bags Gallon 100ct',
		desc: 'Zip lock freezer bags, gallon size, 100 count box',
		descShort: 'Zip Bags Gallon 100ct',
		retailPrice: 9.99,
		cost: 4.25,
		packingZoneCode: 10,
		storageCode: 'NF',
		conveyable: false,
	},

	// RF — Restricted Food (20)
	{
		dept: 54,
		class: 1,
		item: 1,
		upc: '054010001000',
		name: 'Wine Red Cabernet 750ml',
		desc: 'Cabernet Sauvignon red wine, 750ml bottle, California',
		descShort: 'Wine Red Cab Sauv 750ml',
		retailPrice: 12.99,
		cost: 5.75,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 54,
		class: 1,
		item: 2,
		upc: '054010002000',
		name: 'Wine White Chardonnay 750ml',
		desc: 'Chardonnay white wine, 750ml bottle, buttery finish',
		descShort: 'Wine White Chard 750ml',
		retailPrice: 11.99,
		cost: 5.25,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 54,
		class: 1,
		item: 3,
		upc: '054010003000',
		name: 'Wine Rose 750ml',
		desc: 'Dry rose wine, 750ml bottle, strawberry notes',
		descShort: 'Wine Rose Dry 750ml',
		retailPrice: 10.99,
		cost: 4.75,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 54,
		class: 1,
		item: 4,
		upc: '054010004000',
		name: 'Beer Lager 12pk 12oz',
		desc: 'American lager beer, 12 oz cans, 12 pack',
		descShort: 'Lager Beer 12pk 12oz',
		retailPrice: 14.99,
		cost: 7.0,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 54,
		class: 1,
		item: 5,
		upc: '054010005000',
		name: 'Beer IPA 6pk 12oz',
		desc: 'India pale ale, 12 oz bottles, 6 pack, hoppy finish',
		descShort: 'IPA Beer 6pk 12oz',
		retailPrice: 10.99,
		cost: 5.0,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 54,
		class: 1,
		item: 6,
		upc: '054010006000',
		name: 'Hard Seltzer Variety 12pk',
		desc: 'Hard seltzer, assorted fruit flavors, 12 oz, 12 pack',
		descShort: 'Hard Seltzer Vty 12pk',
		retailPrice: 16.99,
		cost: 8.0,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 54,
		class: 1,
		item: 7,
		upc: '054010007000',
		name: 'Cider Apple 6pk 12oz',
		desc: 'Hard apple cider, 12 oz bottles, 6 pack, crisp and refreshing',
		descShort: 'Cider Apple 6pk 12oz',
		retailPrice: 9.99,
		cost: 4.5,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 54,
		class: 1,
		item: 8,
		upc: '054010008000',
		name: 'Wine Sparkling Brut 750ml',
		desc: 'Brut sparkling wine, 750ml, California, 12% ABV',
		descShort: 'Sparkling Wine Brut 750ml',
		retailPrice: 13.99,
		cost: 6.25,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 54,
		class: 1,
		item: 9,
		upc: '054010009000',
		name: 'Beer Stout 6pk 12oz',
		desc: 'Oatmeal stout, 12 oz bottles, 6 pack, dark roasted',
		descShort: 'Stout Beer 6pk 12oz',
		retailPrice: 10.49,
		cost: 4.75,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 54,
		class: 1,
		item: 10,
		upc: '054010010000',
		name: 'Wine Pinot Noir 750ml',
		desc: 'Pinot Noir red wine, 750ml, light-bodied, cherry notes',
		descShort: 'Wine Pinot Noir 750ml',
		retailPrice: 13.99,
		cost: 6.25,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 59,
		class: 1,
		item: 1,
		upc: '059010001000',
		name: 'Butter Salted 4ct 1lb',
		desc: 'Salted butter, 4 sticks per pound, grade AA',
		descShort: 'Butter Salted 4ct 1lb',
		retailPrice: 5.49,
		cost: 2.5,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 59,
		class: 1,
		item: 2,
		upc: '059010002000',
		name: 'Eggs Large White 18ct',
		desc: 'Grade A large white eggs, 18 count carton',
		descShort: 'Eggs Large White 18ct',
		retailPrice: 5.99,
		cost: 3.0,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 59,
		class: 1,
		item: 3,
		upc: '059010003000',
		name: 'Milk Whole Gallon',
		desc: 'Whole milk, 1 gallon, vitamin D added, homogenized',
		descShort: 'Milk Whole 1gal',
		retailPrice: 4.49,
		cost: 2.25,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 59,
		class: 1,
		item: 4,
		upc: '059010004000',
		name: 'Cheese Shredded 3-Cheese 32oz',
		desc: '3-cheese blend shredded cheese, 32 oz bag, refrigerated',
		descShort: 'Cheese Shred 3-Chz 32oz',
		retailPrice: 9.99,
		cost: 5.0,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 59,
		class: 1,
		item: 5,
		upc: '059010005000',
		name: 'Yogurt Greek Plain 32oz',
		desc: 'Plain Greek yogurt, 32 oz tub, 2% milkfat, protein-rich',
		descShort: 'Yogurt Greek Plain 32oz',
		retailPrice: 6.99,
		cost: 3.5,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 59,
		class: 1,
		item: 6,
		upc: '059010006000',
		name: 'Cream Cheese 3pk 8oz',
		desc: 'Original cream cheese, 8 oz blocks, 3 pack, refrigerated',
		descShort: 'Cream Cheese 3pk 8oz',
		retailPrice: 8.99,
		cost: 4.5,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 59,
		class: 1,
		item: 7,
		upc: '059010007000',
		name: 'Orange Juice Chilled 89oz',
		desc: 'Not from concentrate chilled orange juice, 89 oz carton',
		descShort: 'OJ Chilled NFC 89oz',
		retailPrice: 7.49,
		cost: 3.75,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 59,
		class: 1,
		item: 8,
		upc: '059010008000',
		name: 'Sour Cream 24oz',
		desc: 'Regular sour cream, 24 oz tub, refrigerated',
		descShort: 'Sour Cream 24oz',
		retailPrice: 3.99,
		cost: 2.0,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 59,
		class: 1,
		item: 9,
		upc: '059010009000',
		name: 'Cheddar Cheese Block 32oz',
		desc: 'Sharp cheddar cheese block, 32 oz, aged 9 months',
		descShort: 'Cheddar Blk Sharp 32oz',
		retailPrice: 10.99,
		cost: 5.5,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},
	{
		dept: 59,
		class: 1,
		item: 10,
		upc: '059010010000',
		name: 'Bacon 16oz Thick Cut',
		desc: 'Thick cut bacon, naturally smoked, 16 oz package',
		descShort: 'Bacon Thick Cut 16oz',
		retailPrice: 8.99,
		cost: 4.5,
		packingZoneCode: 10,
		storageCode: 'RF',
		conveyable: true,
	},

	// RS — Restricted Reserve (23)
	{
		dept: 78,
		class: 1,
		item: 1,
		upc: '078010001000',
		name: 'Smart Watch Fitness GPS',
		desc: 'Fitness GPS smart watch, heart rate monitor, 7-day battery',
		descShort: 'Smart Watch GPS Fitness',
		retailPrice: 79.99,
		cost: 36.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 78,
		class: 1,
		item: 2,
		upc: '078010002000',
		name: 'Wireless Speaker Portable',
		desc: 'Portable bluetooth speaker, 360 sound, waterproof, 12hr battery',
		descShort: 'BT Speaker Portable WP',
		retailPrice: 49.99,
		cost: 22.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 78,
		class: 1,
		item: 3,
		upc: '078010003000',
		name: 'Tablet 10in 64GB WiFi',
		desc: '10 inch tablet, 64GB storage, WiFi, front and rear cameras',
		descShort: 'Tablet 10in 64GB WiFi',
		retailPrice: 119.99,
		cost: 55.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 78,
		class: 1,
		item: 4,
		upc: '078010004000',
		name: 'Wireless Headphones Over-Ear',
		desc: 'Over-ear wireless headphones, active noise cancelling, 30hr battery',
		descShort: 'Hdphones OE ANC 30hr',
		retailPrice: 59.99,
		cost: 27.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 78,
		class: 1,
		item: 5,
		upc: '078010005000',
		name: 'Action Camera 4K Waterproof',
		desc: '4K action camera, waterproof to 30m, image stabilization, WiFi',
		descShort: 'Action Cam 4K WP 30m',
		retailPrice: 89.99,
		cost: 40.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 78,
		class: 1,
		item: 6,
		upc: '078010006000',
		name: 'Smart Home Hub 4-Device Kit',
		desc: 'Smart home starter kit, hub and 4 smart plugs, voice assistant compatible',
		descShort: 'Smart Home Kit 4-Dev',
		retailPrice: 79.99,
		cost: 35.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 78,
		class: 1,
		item: 7,
		upc: '078010007000',
		name: 'Digital Picture Frame 10in WiFi',
		desc: '10 inch digital picture frame, WiFi, cloud sync, touch screen',
		descShort: 'Digital Frame 10in WiFi',
		retailPrice: 69.99,
		cost: 31.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 78,
		class: 1,
		item: 8,
		upc: '078010008000',
		name: 'Robot Vacuum Auto-Recharge',
		desc: 'Robot vacuum cleaner, auto-recharge, edge cleaning, 90min runtime',
		descShort: 'Robot Vacuum Auto-Rchg',
		retailPrice: 149.99,
		cost: 67.0,
		packingZoneCode: 6,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 87,
		class: 1,
		item: 1,
		upc: '087010001000',
		name: 'Gaming Controller Wireless',
		desc: 'Wireless gaming controller, compatible with PC and console, vibration',
		descShort: 'Gaming Controller Wirlss',
		retailPrice: 39.99,
		cost: 18.0,
		packingZoneCode: 8,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 87,
		class: 1,
		item: 2,
		upc: '087010002000',
		name: 'Gaming Headset 7.1 Surround',
		desc: '7.1 virtual surround gaming headset, USB, noise cancelling mic',
		descShort: 'Gaming Headset 7.1 USB',
		retailPrice: 49.99,
		cost: 22.0,
		packingZoneCode: 8,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 87,
		class: 1,
		item: 3,
		upc: '087010003000',
		name: 'Gaming Mouse Precision',
		desc: 'High precision gaming mouse, 12000 DPI, programmable buttons, RGB',
		descShort: 'Gaming Mouse 12000DPI',
		retailPrice: 34.99,
		cost: 15.5,
		packingZoneCode: 8,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 87,
		class: 1,
		item: 4,
		upc: '087010004000',
		name: 'Gaming Keyboard Mechanical',
		desc: 'Mechanical gaming keyboard, tactile switches, RGB backlit',
		descShort: 'Gaming KB Mech RGB',
		retailPrice: 59.99,
		cost: 27.0,
		packingZoneCode: 8,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 87,
		class: 1,
		item: 5,
		upc: '087010005000',
		name: 'Gaming Chair Racing Style',
		desc: 'Racing style gaming chair, lumbar support, reclining, black red',
		descShort: 'Gaming Chair Race Blk/Red',
		retailPrice: 179.99,
		cost: 80.0,
		packingZoneCode: 8,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 87,
		class: 1,
		item: 6,
		upc: '087010006000',
		name: 'Gaming Monitor 24in 144Hz',
		desc: '24 inch gaming monitor, 144Hz refresh rate, 1ms response, FHD',
		descShort: 'Gaming Mon 24in 144Hz',
		retailPrice: 199.99,
		cost: 90.0,
		packingZoneCode: 8,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 87,
		class: 1,
		item: 7,
		upc: '087010007000',
		name: 'VR Headset All-In-One',
		desc: 'All-in-one VR headset, 128GB, standalone, 6DOF tracking',
		descShort: 'VR Headset AIO 128GB',
		retailPrice: 299.99,
		cost: 135.0,
		packingZoneCode: 8,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 87,
		class: 1,
		item: 8,
		upc: '087010008000',
		name: 'Gift Card Gaming $50',
		desc: 'Digital gaming gift card, $50 value, major gaming platform',
		descShort: 'Gift Card Gaming $50',
		retailPrice: 50.0,
		cost: 48.0,
		packingZoneCode: 8,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 1,
		item: 1,
		upc: '085010001000',
		name: 'Power Bank 20000mAh',
		desc: '20000mAh portable power bank, dual USB-C, fast charge 65W',
		descShort: 'Power Bank 20000mAh 65W',
		retailPrice: 39.99,
		cost: 17.5,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 1,
		item: 2,
		upc: '085010002000',
		name: 'Smart Thermostat WiFi',
		desc: 'WiFi smart thermostat, programmable, works with Alexa and Google',
		descShort: 'Smart Thermostat WiFi',
		retailPrice: 69.99,
		cost: 31.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 1,
		item: 3,
		upc: '085010003000',
		name: 'Security Camera Outdoor 2pk',
		desc: 'Outdoor security camera, 1080p, motion detection, 2 pack',
		descShort: 'Security Cam Outdoor 2pk',
		retailPrice: 89.99,
		cost: 40.0,
		packingZoneCode: 9,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 1,
		item: 4,
		upc: '085010004000',
		name: 'Smart Doorbell Video WiFi',
		desc: 'Video doorbell, 1080p HD, WiFi, motion alerts, two-way audio',
		descShort: 'Doorbell Video WiFi HD',
		retailPrice: 79.99,
		cost: 35.0,
		packingZoneCode: 9,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 1,
		item: 5,
		upc: '085010005000',
		name: 'Dash Cam Dual 4K Front Rear',
		desc: 'Dual dash cam, 4K front 1080p rear, night vision, GPS',
		descShort: 'Dash Cam Dual 4K F/R',
		retailPrice: 99.99,
		cost: 45.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 1,
		item: 6,
		upc: '085010006000',
		name: 'E-Reader 6in 16GB',
		desc: '6 inch e-reader, 16GB storage, backlit, waterproof, weeks of battery',
		descShort: 'E-Reader 6in 16GB WP',
		retailPrice: 99.99,
		cost: 45.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 1,
		item: 7,
		upc: '085010007000',
		name: 'Portable Projector Mini 1080p',
		desc: 'Mini 1080p portable projector, 200 ANSI lumens, HDMI and USB',
		descShort: 'Projector Mini 1080p',
		retailPrice: 129.99,
		cost: 58.0,
		packingZoneCode: 5,
		storageCode: 'RS',
		conveyable: false,
	},

	// BS — Security (20)
	{
		dept: 79,
		class: 1,
		item: 1,
		upc: '079010001000',
		name: 'Diamond Stud Earrings .25ctw',
		desc: 'Diamond stud earrings, .25 carat total weight, 10K white gold',
		descShort: 'Diamond Studs .25ctw 10K',
		retailPrice: 199.99,
		cost: 110.0,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 79,
		class: 1,
		item: 2,
		upc: '079010002000',
		name: 'Sterling Silver Necklace 18in',
		desc: '18 inch sterling silver chain necklace, 1.5mm box chain',
		descShort: 'S/S Necklace 18in Chain',
		retailPrice: 29.99,
		cost: 14.0,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 79,
		class: 1,
		item: 3,
		upc: '079010003000',
		name: 'Gold Hoop Earrings 14K 1in',
		desc: '14K yellow gold hoop earrings, 1 inch diameter, high polish',
		descShort: 'Gold Hoops 14K 1in',
		retailPrice: 149.99,
		cost: 82.0,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 79,
		class: 1,
		item: 4,
		upc: '079010004000',
		name: 'Watch Men Analog SS Bracelet',
		desc: "Men's analog watch, stainless steel bracelet, date window, water resistant",
		descShort: 'Watch Men Analog SS',
		retailPrice: 89.99,
		cost: 40.0,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 79,
		class: 1,
		item: 5,
		upc: '079010005000',
		name: 'Watch Women Quartz Rose Gold',
		desc: "Women's quartz watch, rose gold tone case, leather band",
		descShort: 'Watch Women RG Leather',
		retailPrice: 79.99,
		cost: 35.0,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 79,
		class: 1,
		item: 6,
		upc: '079010006000',
		name: 'Pearl Strand Necklace 16in',
		desc: '16 inch cultured pearl strand necklace, sterling silver clasp',
		descShort: 'Pearl Strand Necklace 16in',
		retailPrice: 59.99,
		cost: 28.0,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 79,
		class: 1,
		item: 7,
		upc: '079010007000',
		name: 'Gemstone Ring Size 7 S/S',
		desc: 'Sterling silver gemstone cocktail ring, size 7, amethyst stone',
		descShort: 'Gemstone Ring Sz7 S/S',
		retailPrice: 49.99,
		cost: 22.0,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 79,
		class: 1,
		item: 8,
		upc: '079010008000',
		name: 'Bracelet Beaded Natural Stone',
		desc: 'Natural stone beaded stretch bracelet, 7 inch, mixed stones',
		descShort: 'Bracelet Beaded Nat Stone',
		retailPrice: 19.99,
		cost: 8.5,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 1,
		upc: '085020001000',
		name: 'Laptop 15in 512GB SSD',
		desc: '15.6 inch laptop, Intel i5, 8GB RAM, 512GB SSD, Windows 11',
		descShort: 'Laptop 15in i5 512GB',
		retailPrice: 499.99,
		cost: 280.0,
		packingZoneCode: 5,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 2,
		upc: '085020002000',
		name: 'Laptop 13in 256GB Ultrabook',
		desc: '13 inch ultrabook, Intel i7, 16GB RAM, 256GB SSD, touch screen',
		descShort: 'Laptop 13in i7 Touch',
		retailPrice: 699.99,
		cost: 395.0,
		packingZoneCode: 5,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 3,
		upc: '085020003000',
		name: 'Smartphone 128GB Unlocked',
		desc: 'Unlocked smartphone, 128GB, 6.1 inch display, triple camera system',
		descShort: 'Smartphone 128GB Unl',
		retailPrice: 449.99,
		cost: 250.0,
		packingZoneCode: 5,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 4,
		upc: '085020004000',
		name: 'Smartphone 256GB Unlocked',
		desc: 'Unlocked flagship smartphone, 256GB, 6.7 inch display, 5G',
		descShort: 'Smartphone 256GB 5G Unl',
		retailPrice: 649.99,
		cost: 365.0,
		packingZoneCode: 5,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 5,
		upc: '085020005000',
		name: 'Wireless Earbuds ANC Premium',
		desc: 'Premium true wireless earbuds, active noise cancelling, 36hr total',
		descShort: 'TWS Earbuds ANC 36hr',
		retailPrice: 149.99,
		cost: 68.0,
		packingZoneCode: 5,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 6,
		upc: '085020006000',
		name: 'Smart Watch Premium GPS AMOLED',
		desc: 'Premium GPS smart watch, AMOLED display, health sensors, 14-day battery',
		descShort: 'Smart Watch Premium GPS',
		retailPrice: 249.99,
		cost: 115.0,
		packingZoneCode: 5,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 7,
		upc: '085020007000',
		name: 'Tablet Pro 12in 128GB LTE',
		desc: '12 inch pro tablet, 128GB, LTE cellular, stylus compatible',
		descShort: 'Tablet Pro 12in 128GB LTE',
		retailPrice: 399.99,
		cost: 225.0,
		packingZoneCode: 5,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 8,
		upc: '085020008000',
		name: 'Gift Card Visa $100',
		desc: 'Visa prepaid gift card, $100 value, no fees after purchase',
		descShort: 'Gift Card Visa $100',
		retailPrice: 100.0,
		cost: 99.0,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 9,
		upc: '085020009000',
		name: 'Gift Card Visa $50',
		desc: 'Visa prepaid gift card, $50 value, no fees after purchase',
		descShort: 'Gift Card Visa $50',
		retailPrice: 50.0,
		cost: 49.0,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 10,
		upc: '085020010000',
		name: 'Gift Card Visa $25',
		desc: 'Visa prepaid gift card, $25 value, no fees after purchase',
		descShort: 'Gift Card Visa $25',
		retailPrice: 25.0,
		cost: 24.0,
		packingZoneCode: 9,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 11,
		upc: '085020011000',
		name: 'Drone Foldable 4K Camera',
		desc: 'Foldable drone with 4K camera, 30min flight time, obstacle avoidance',
		descShort: 'Drone Foldable 4K 30min',
		retailPrice: 299.99,
		cost: 135.0,
		packingZoneCode: 5,
		storageCode: 'BS',
		conveyable: false,
	},
	{
		dept: 85,
		class: 2,
		item: 12,
		upc: '085020012000',
		name: 'Mirrorless Camera 24MP Kit',
		desc: '24MP mirrorless camera kit with 16-50mm lens, 4K video',
		descShort: 'Mirrorless Cam 24MP Kit',
		retailPrice: 649.99,
		cost: 365.0,
		packingZoneCode: 5,
		storageCode: 'BS',
		conveyable: false,
	},
];

// Group items by storage code for lookup during pallet generation
const itemsByStorageCode: Record<string, ItemDef[]> = {};
for (const item of ITEMS) {
	if (!itemsByStorageCode[item.storageCode]) itemsByStorageCode[item.storageCode] = [];
	itemsByStorageCode[item.storageCode].push(item);
}

// ─── Location + Pallet generation ────────────────────────────────────────────

type LocationRow = {
	aisle: number;
	bin: number;
	level: number;
	zone: number;
	status: string;
	storageCode: string;
	size: string;
	contraction: boolean;
};

/**
 * Contraction rules for the CR/FD/BK/NR/NF pattern-digit aisles only, per direct
 * instruction:
 *   1. Every Level 1 location contracts.
 *   2. Level 8 contracts on **even** bins wherever Small exists — digit 4's uniform
 *      Small (both sides), or digit 8's even side.
 *   3. Levels 8-10 contract on **odd** bins wherever Half Small exists — digit 5's
 *      uniform Half Small (both sides), or digit 9's odd side.
 * The odd/even assignment in 2/3 is deliberately the *opposite* of which side each type
 * happens to live on in the split digits (Small lives on digit 8's *even* side; Half
 * Small on digit 9's *odd* side) — chosen so the same physical side always contracts the
 * same way everywhere in the warehouse, whether the aisle is pure-type or split. Digit
 * 6's shorter Small stretch (levels 4-5) and digit 7's shorter Half-Small stretch
 * (levels 4-5) are never level 8/8-10, so they don't contract beyond rule 1 — the
 * instruction only ever mentions level 8/8-10.
 *
 * BS/RF/RS (aisles 200/730) and the 201-204 XS-overflow aisles are untouched — the
 * existing app already exempts BS/RF/RS from level-1 contraction, and these new rules
 * are explicitly scoped to CR/FD/BK/NR/NF only, so that exemption is preserved as-is
 * rather than extended.
 */
function isContractedLocation(digit: number, bin: number, level: number): boolean {
	if (level === 1) return true;
	const even = bin % 2 === 0;
	const odd = !even;
	if (level === 8 && even && (digit === 4 || digit === 8)) return true;
	if (level >= 8 && level <= 10 && odd && (digit === 5 || digit === 9)) return true;
	return false;
}

type PalletRow = {
	pid: number;
	dept: number;
	class: number;
	item: number;
	receivedPallets: number;
	currentPallets: number;
	receivedCartons: number;
	currentCartons: number;
	receivedSSPs: number;
	currentSSPs: number;
	cartonsPerPallet: number;
	vcp: number;
	ssp: number;
	status: string;
	locationAisle: number;
	locationBin: number;
	locationLevel: number;
	storageCode: string;
	size: string;
	zone: number;
	receivedByZ: string;
	receivedAt: Date;
	putByZ: string;
	putAt: Date;
	lastPulledByZ: null;
	lastPulledAt: null;
	// Every pallet this generator builds represents a "received via inbound" pallet — no real
	// Inbound receiving flow exists yet, so DEMO1234 is a placeholder for both (a manually
	// PAR-created pallet gets null instead — see pallets.ts's reinstate handler).
	// expirationDate stays null even for food items; only ever set by a worker via PII's Edit
	// Mode.
	poNumber: string;
	apptNumber: string;
};

const VCP_OPTIONS = [6, 8, 10, 12, 16, 20, 24];

/** Generates every Location row (and a STORED Pallet for ~90% of them) across all aisles. */
function buildLocationsAndPallets() {
	const locations: LocationRow[] = [];
	const pallets: PalletRow[] = [];

	/** Generates every (bin, level) Location in one aisle, plus a Pallet for stored ones.
	 *  `maxLevelOf`/`sizeOf` take `bin` (not just `level`) since the split pattern digits
	 *  8/9 give odd and even bins different builds *and* different max levels within the
	 *  same aisle. `contractionOf` is passed in rather than always calling the new
	 *  CR/FD/BK/NR/NF-only `isContractedLocation` — the folded (200/730) and XS-overflow
	 *  (201-204) aisles have no contraction rule at all, so their call sites just pass
	 *  `() => false`. */
	function addAisle(
		aisle: number,
		bins: number[],
		maxLevelOf: (bin: number) => number,
		zoneOf: (bin: number) => number,
		sizeOf: (bin: number, level: number) => string,
		scOf: (bin: number, level: number) => string,
		contractionOf: (bin: number, level: number) => boolean
	) {
		for (const bin of bins) {
			const maxLevel = maxLevelOf(bin);
			for (let level = 1; level <= maxLevel; level++) {
				const zone = zoneOf(bin);
				const size = sizeOf(bin, level);
				const storageCode = scOf(bin, level);
				const stored = Math.random() < 0.9;

				const contraction = contractionOf(bin, level);
				locations.push({
					aisle,
					bin,
					level,
					zone,
					status: stored ? 'STORED' : 'EMPTY',
					storageCode,
					size,
					contraction,
				});

				if (stored) {
					const itemPool = itemsByStorageCode[storageCode];
					if (!itemPool?.length) return;
					const itm = randomFrom(itemPool);
					const pid = genPid();
					const vcp = randomFrom(VCP_OPTIONS);
					const ssp = Math.random() < 0.5 ? vcp : vcp / 2;
					const cartons = randomInt(1, 20);
					// 60% of locations are carton-only (pallet has been broken); 40% still have a full pallet unit.
					const hasFullPallet = Math.random() < 0.4 ? 1 : 0;
					const receivedAt = randomDate(365);
					const putAt = new Date(receivedAt.getTime() + randomInt(1, 8) * 3_600_000);

					pallets.push({
						pid,
						dept: itm.dept,
						class: itm.class,
						item: itm.item,
						receivedPallets: hasFullPallet,
						currentPallets: hasFullPallet,
						receivedCartons: cartons,
						currentCartons: cartons,
						receivedSSPs: 0,
						currentSSPs: 0,
						cartonsPerPallet: cartonsPerPalletFor(cartons, 0),
						vcp,
						ssp,
						status: 'STORED',
						locationAisle: aisle,
						locationBin: bin,
						locationLevel: level,
						storageCode,
						size,
						zone,
						receivedByZ: 'z002p21',
						receivedAt,
						putByZ: 'z002p22',
						putAt,
						lastPulledByZ: null,
						lastPulledAt: null,
						poNumber: 'DEMO1234',
						apptNumber: 'DEMO1234',
					});
				}
			}
		}
	}

	// Standard pattern-digit aisles: CR 300-309, FD 310-319, BK 320-329, NR 100-109,
	// NF 110-119. `aisle % 10` is the pattern digit (0-9) determining the build.
	const stdBins = Array.from({ length: 128 }, (_, i) => i + 1);
	const standardAisles = [300, 310, 320, 100, 110].flatMap((start) =>
		Array.from({ length: 10 }, (_, i) => start + i)
	);
	for (const aisle of standardAisles) {
		const digit = patternDigit(aisle);
		const storageCode = getBlockStorageCode(aisle);
		addAisle(
			aisle,
			stdBins,
			(bin) => patternMaxLevel(digit, bin),
			getZone128,
			(bin, lvl) => patternSize(digit, lvl, bin),
			() => storageCode,
			(bin, lvl) => isContractedLocation(digit, bin, lvl)
		);
	}

	// Aisle 730 — RF (odd bins) / RS (even bins), folded shape (Zone 1 = 96 XS bins at 13
	// levels [bins 97-192], Zones 2-4 = 32 "regular" bins each at 5 levels [bins 1-96]).
	// Replaces where "330" would have fallen next in the plain 3xx sequence — 330 itself
	// doesn't exist. No contraction rule applies (existing BS/RF/RS exemption, preserved
	// as-is).
	const bins1to192 = Array.from({ length: 192 }, (_, i) => i + 1);
	addAisle(
		730,
		bins1to192,
		foldedMaxLevel,
		foldedZoneOf,
		foldedSize,
		(bin) => (bin % 2 === 1 ? 'RF' : 'RS'),
		() => false
	);

	// Aisle 200 — BS, same folded shape as 730 but no odd/even storage-code split (BS
	// both sides). Real and displayed number both 200 — BS isn't Restricted freight, so
	// it doesn't borrow 730's relabeling convention.
	addAisle(
		200,
		bins1to192,
		foldedMaxLevel,
		foldedZoneOf,
		foldedSize,
		() => 'BS',
		() => false
	);

	// Aisles 201-204 — dedicated XS overflow for CR/FD/BK/NR/NF, 192 bins/13 levels each,
	// storage code split purely by level (no zone dependency, no odd/even split). 201 and
	// 202 are identical parallel aisles. No contraction (all XS).
	const xsOverflowAisles: { aisle: number; scOf: (level: number) => string }[] = [
		{ aisle: 201, scOf: (lvl) => (lvl <= 9 ? 'CR' : 'FD') },
		{ aisle: 202, scOf: (lvl) => (lvl <= 9 ? 'CR' : 'FD') },
		{ aisle: 203, scOf: () => 'BK' },
		{ aisle: 204, scOf: (lvl) => (lvl <= 9 ? 'NR' : 'NF') },
	];
	for (const { aisle, scOf } of xsOverflowAisles) {
		addAisle(
			aisle,
			bins1to192,
			() => 13,
			getZone192,
			() => 'XS',
			(_bin, lvl) => scOf(lvl),
			() => false
		);
	}

	const staged = applyStaging(locations);

	return { locations, pallets, staged };
}

type PendingPalletRow = {
	pid: number;
	dept: number;
	class: number;
	item: number;
	receivedPallets: number;
	currentPallets: number;
	receivedCartons: number;
	currentCartons: number;
	receivedSSPs: number;
	currentSSPs: number;
	cartonsPerPallet: number;
	vcp: number;
	ssp: number;
	status: string;
	locationAisle: null;
	locationBin: null;
	locationLevel: null;
	// A pallet always has a Storage Code/Size, even before its first put — see
	// `reinstatePallet`'s (api/functions/pallets.ts) and `reseedTestData`'s
	// (api/functions/demo-reseed.ts) own matching fixes. `zone` has no equivalent (a
	// PUT_PENDING pallet was never stored anywhere, so there's no zone to inherit yet —
	// zone is location-derived, not item-derived, unlike Storage Code).
	storageCode: string;
	size: string;
	receivedByZ: string;
	receivedAt: Date;
	poNumber: string;
	apptNumber: string;
};

/** At least this many PUT_PENDING pallets get generated for every distinct (Storage Code,
 *  Size) combination actually present in the Location table — direct instruction, so every
 *  combo the Pallet ID Demo Scanner's Storage Code/Size filters can select always has real
 *  matching Put Pending data to find, not just whichever combos happened to get one from
 *  general random chance. */
const PENDING_PALLETS_PER_COMBO = 12;

/**
 * Generates `PENDING_PALLETS_PER_COMBO` fresh PUT_PENDING pallets for every distinct
 * (Storage Code, Size) combo present in the given locations — mirrors
 * `reseedTestData`'s (api/functions/demo-reseed.ts) own combo-based generation exactly,
 * so `npx prisma db seed` alone (not just the pre-login "Reseed Test Data" dev-tools
 * button) guarantees a real, findable Put Pending pallet for every combo from the start.
 *
 * @param locations - every already-generated Location row, to derive the distinct
 *   (storageCode, size) combos from
 * @returns fresh `PendingPalletRow` entries — callers insert these separately from the
 *   main `pallets` array (different shape: no location, no putBy/putAt)
 */
/**
 * Derives each aisle's Location Setup structure (#143) from its generated locations: the
 * aisle's sides and bin span, each zone's bin range, and one zone setting per zone ×
 * side × level. Every generator above builds a zone-side-level uniformly, so taking the
 * first location seen for each is exact.
 */
function buildAisleStructure(locations: LocationRow[]) {
	const aisles = new Map<
		number,
		{ odd: boolean; even: boolean; firstBin: number; lastBin: number }
	>();
	const zones = new Map<
		string,
		{ aisle: number; zone: number; startBin: number; endBin: number }
	>();
	const settings = new Map<
		string,
		{ aisle: number; zone: number; side: string; level: number; storageCode: string; size: string }
	>();

	for (const loc of locations) {
		const side = loc.bin % 2 === 1 ? 'ODD' : 'EVEN';
		const a = aisles.get(loc.aisle) ?? {
			odd: false,
			even: false,
			firstBin: loc.bin,
			lastBin: loc.bin,
		};
		if (side === 'ODD') a.odd = true;
		else a.even = true;
		a.firstBin = Math.min(a.firstBin, loc.bin);
		a.lastBin = Math.max(a.lastBin, loc.bin);
		aisles.set(loc.aisle, a);

		const zoneKey = `${loc.aisle}|${loc.zone}`;
		const z = zones.get(zoneKey) ?? {
			aisle: loc.aisle,
			zone: loc.zone,
			startBin: loc.bin,
			endBin: loc.bin,
		};
		z.startBin = Math.min(z.startBin, loc.bin);
		z.endBin = Math.max(z.endBin, loc.bin);
		zones.set(zoneKey, z);

		const settingKey = `${loc.aisle}|${loc.zone}|${side}|${loc.level}`;
		if (!settings.has(settingKey)) {
			settings.set(settingKey, {
				aisle: loc.aisle,
				zone: loc.zone,
				side,
				level: loc.level,
				storageCode: loc.storageCode,
				size: loc.size,
			});
		}
	}

	return {
		aisles: [...aisles].map(([aisle, a]) => ({
			aisle,
			sides: a.odd && a.even ? 'BOTH' : a.odd ? 'ODD' : 'EVEN',
			firstBin: a.firstBin,
			lastBin: a.lastBin,
		})),
		zones: [...zones.values()],
		settings: [...settings.values()],
	};
}

function buildPendingPallets(locations: LocationRow[]): PendingPalletRow[] {
	const combos = new Set(locations.map((l) => `${l.storageCode}|${l.size}`));
	const now = new Date();
	const pending: PendingPalletRow[] = [];

	for (const combo of combos) {
		const [storageCode, size] = combo.split('|');
		const itemPool = itemsByStorageCode[storageCode];
		if (!itemPool?.length) continue;

		for (let i = 0; i < PENDING_PALLETS_PER_COMBO; i++) {
			const itm = randomFrom(itemPool);
			const vcp = randomFrom(VCP_OPTIONS);
			const ssp = Math.random() < 0.5 ? vcp : vcp / 2;
			const receivedCartons = randomInt(6, 20);
			const receivedSSPs = receivedCartons * ssp;

			pending.push({
				pid: genPid(),
				dept: itm.dept,
				class: itm.class,
				item: itm.item,
				receivedPallets: 0,
				currentPallets: 0,
				receivedCartons,
				currentCartons: receivedCartons,
				receivedSSPs,
				currentSSPs: receivedSSPs,
				cartonsPerPallet: cartonsPerPalletFor(receivedCartons, receivedSSPs),
				vcp,
				ssp,
				status: 'PUT_PENDING',
				locationAisle: null,
				locationBin: null,
				locationLevel: null,
				storageCode,
				size,
				receivedByZ: 'z002p21',
				receivedAt: now,
				poNumber: 'DEMO1234',
				apptNumber: 'DEMO1234',
			});
		}
	}

	return pending;
}

/**
 * Multi-occupant demo data (issue #87 / LII v1.6.9's "Multiple Pallet IDs" status
 * picker). Normal seeding above gives each STORED location at most one occupant pallet —
 * a second pallet legitimately sharing a location only happens via MNP's dual-occupancy
 * "Proceed Anyway" override (v1.6.3), which never runs during seeding, so nothing above
 * ever produces one. This generates it explicitly: 10 already-STORED locations get one
 * extra occupant (2 total), 10 get three extra (4 total). Each occupant at a given
 * location always carries a distinct DPCI — never the same item twice in one location —
 * so LII's pallet-paging UI has something meaningfully different to page through, not
 * duplicate rows. Extra pallets copy their base location's storageCode/size/zone (same
 * "pallet always inherits from wherever it's STORED" rule every other pallet follows)
 * and get fresh unique pids via genPid().
 *
 * @param pallets - every already-generated STORED pallet (each still the sole occupant
 *   of its own location at this point) — used both as the pool of candidate locations to
 *   double/quadruple up and as the source of each location's already-used DPCI to avoid
 *   colliding with.
 * @returns Additional PalletRow entries only — callers append these to the main `pallets`
 *   array before insertion; the base occupant pallets themselves are untouched.
 */
function addMultiOccupancyPallets(pallets: PalletRow[]): PalletRow[] {
	const extra: PalletRow[] = [];
	const TARGET_COUNTS = [...Array<number>(10).fill(2), ...Array<number>(10).fill(4)];

	// Only locations whose storage code stocks enough distinct items to give every
	// occupant (up to 4) a unique DPCI — avoids ever reusing an item at one location.
	const eligible = shuffle(
		pallets.filter((p) => (itemsByStorageCode[p.storageCode]?.length ?? 0) >= 4)
	);

	TARGET_COUNTS.forEach((targetCount, i) => {
		const base = eligible[i];
		if (!base) return; // fewer eligible locations than requested — dataset too small, skip the rest

		const usedItems = new Set([`${base.dept}-${base.class}-${base.item}`]);
		const candidatePool = shuffle(itemsByStorageCode[base.storageCode]);

		let added = 0;
		for (const itm of candidatePool) {
			if (added >= targetCount - 1) break;
			const key = `${itm.dept}-${itm.class}-${itm.item}`;
			if (usedItems.has(key)) continue;
			usedItems.add(key);
			added++;

			const vcp = randomFrom(VCP_OPTIONS);
			const ssp = Math.random() < 0.5 ? vcp : vcp / 2;
			const cartons = randomInt(1, 20);
			const hasFullPallet = Math.random() < 0.4 ? 1 : 0;
			const receivedAt = randomDate(365);
			const putAt = new Date(receivedAt.getTime() + randomInt(1, 8) * 3_600_000);

			extra.push({
				pid: genPid(),
				dept: itm.dept,
				class: itm.class,
				item: itm.item,
				receivedPallets: hasFullPallet,
				currentPallets: hasFullPallet,
				receivedCartons: cartons,
				currentCartons: cartons,
				receivedSSPs: 0,
				currentSSPs: 0,
				cartonsPerPallet: cartonsPerPalletFor(cartons, 0),
				vcp,
				ssp,
				status: 'STORED',
				locationAisle: base.locationAisle,
				locationBin: base.locationBin,
				locationLevel: base.locationLevel,
				storageCode: base.storageCode,
				size: base.size,
				zone: base.zone,
				receivedByZ: 'z002p21',
				receivedAt,
				putByZ: 'z002p22',
				putAt,
				lastPulledByZ: null,
				lastPulledAt: null,
				poNumber: 'DEMO1234',
				apptNumber: 'DEMO1234',
			});
		}
	});

	return extra;
}

/** One location staged by `applyStaging`, carried forward so a matching ActivityLog
 *  entry (issue #52) can be generated for it after locations are inserted. */
type StagedLocation = {
	aisle: number;
	bin: number;
	level: number;
	storageCode: string;
	size: string;
};

/**
 * Demo staging data: converts a portion of each designated aisle's EMPTY locations to
 * STAGED, so the STG/ELZ screens have something realistic to show out of the box. XS
 * aisles (201/202/203/204) are excluded — XS is always CA pull regardless of level and
 * isn't part of the staging workflow. One aisle (302) is staged 100% (fully staged); the
 * rest are staged at varied percentages for visual variety across a demo.
 *
 * Fill order matches `findNextStagingLocation` (api/lib/stagingLogic.ts) exactly — highest
 * bin first, then lowest level within a bin — since that's the real order a GPMer would
 * fill an aisle from the back, not a random scatter.
 *
 * @returns every location just staged, for `buildStagingActivityLog` to generate a
 *   matching ActivityLog STAGE entry against — SAR (Staged Aisle Report) derives a
 *   location's "staged since" age from that log, not from any column on Location itself.
 */
function applyStaging(locations: LocationRow[]): StagedLocation[] {
	const STAGED_AISLES: Record<number, number> = {
		302: 1.0, // CR, digit 2 (Large) — fully staged
		300: 0.25, // CR, digit 0 (Medium)
		304: 0.4, // CR, digit 4 (Small)
		305: 0.55, // CR, digit 5 (Half Small)
		311: 0.7, // FD, digit 1 (Medium)
		323: 0.85, // BK, digit 3 (Large)
		200: 0.35, // BS — mixed XS/Medium/Large/Small/Half Small
		730: 0.6, // RF/RS — mixed
	};

	const staged: StagedLocation[] = [];
	for (const [aisleStr, pct] of Object.entries(STAGED_AISLES)) {
		const aisle = Number(aisleStr);
		const empties = locations
			.filter((l) => l.aisle === aisle && l.status === 'EMPTY')
			.sort((a, b) => b.bin - a.bin || a.level - b.level);

		const stageCount = Math.round(empties.length * pct);
		for (let i = 0; i < stageCount; i++) {
			empties[i].status = 'STAGED';
			staged.push({
				aisle,
				bin: empties[i].bin,
				level: empties[i].level,
				storageCode: empties[i].storageCode,
				size: empties[i].size,
			});
		}
	}
	return staged;
}

// ─── IRP showcase workers (#208) ─────────────────────────────────────────────

interface IrpWorkerProfile {
	zNumber: string;
	firstName: string;
	lastName: string;
	/** Each entry: functionCode, assigned hours (0 = no assignment), target % to goal. */
	functions: { code: string; hours: number; pctGoal: number }[];
}

const IRP_WORKERS: IrpWorkerProfile[] = [
	{
		zNumber: 'z001p01',
		firstName: 'Aiden',
		lastName: 'Torres',
		functions: [{ code: 'CA', hours: 10, pctGoal: 0.9 }],
	},
	{
		zNumber: 'z001p02',
		firstName: 'Brianna',
		lastName: 'Nguyen',
		functions: [{ code: 'FP', hours: 10, pctGoal: 1.2 }],
	},
	{
		zNumber: 'z001p03',
		firstName: 'Carlos',
		lastName: 'Mendez',
		functions: [{ code: 'RP', hours: 10, pctGoal: 1.2 }],
	},
	{
		zNumber: 'z001p04',
		firstName: 'Danielle',
		lastName: 'Park',
		functions: [{ code: 'HP', hours: 10, pctGoal: 0.8 }],
	},
	{
		zNumber: 'z001p10',
		firstName: 'Jordan',
		lastName: 'Whitfield',
		functions: [
			{ code: 'CF', hours: 4, pctGoal: 0.8 },
			{ code: 'CA', hours: 6, pctGoal: 1.3 },
		],
	},
	{
		zNumber: 'z001p11',
		firstName: 'Keisha',
		lastName: 'Bryant',
		functions: [
			{ code: 'HP', hours: 8, pctGoal: 1.0 },
			{ code: 'CA', hours: 2, pctGoal: 1.2 },
		],
	},
	// Worker 12: FP 10h at ~90%, PLUS ~80 RP puts with NO FunctionAssignment for RP.
	{
		zNumber: 'z001p12',
		firstName: 'Luis',
		lastName: 'Reyes',
		functions: [
			{ code: 'FP', hours: 10, pctGoal: 0.9 },
			{ code: 'RP', hours: 0, pctGoal: 0 },
		],
	},
];

/** Goal rates (must match PROD_GOALS above). */
const GOAL_RATE: Record<string, number> = { CA: 180, CF: 180, FP: 30, RP: 45, HP: 60 };
/** ActionType per function code. */
const FUNC_ACTION: Record<string, string> = {
	CA: 'PULL',
	CF: 'PULL',
	FP: 'PULL',
	RP: 'PUT',
	HP: 'PUT',
};

/**
 * Builds Users, FunctionAssignments, and ActivityLog rows for the 7 IRP showcase workers
 * (#208). Each worker's activity log entries are spread across their assigned hours with
 * realistic timestamps. FK references cycle through the first `refCount` items from the
 * ITEMS array and use a fixed set of location coordinates.
 *
 * Worker 12's RP entries (80 puts, no assignment) are the key edge case: IRP sees activity
 * without hours, producing a non-zero "hours of work" contribution to the totals row with
 * zero denominator hours — making weighted total % to goal exceed 100%.
 */
function buildIrpSeedData(pinHash: string) {
	const now = new Date();
	const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	const HOUR = 3_600_000;
	const assignedByZ = 'z002p23'; // Marcus Webb (Lead)

	// FK reference pools — reuse items/locations freely, IRP only counts rows.
	const refItems = ITEMS.slice(0, 20).map((i) => ({ dept: i.dept, class: i.class, item: i.item }));
	const refLocations = [
		{ aisle: 300, bin: 1, level: 1 },
		{ aisle: 300, bin: 2, level: 1 },
		{ aisle: 301, bin: 5, level: 2 },
		{ aisle: 302, bin: 10, level: 3 },
		{ aisle: 303, bin: 15, level: 1 },
		{ aisle: 304, bin: 20, level: 2 },
		{ aisle: 305, bin: 25, level: 1 },
		{ aisle: 306, bin: 30, level: 3 },
		{ aisle: 100, bin: 1, level: 1 },
		{ aisle: 101, bin: 5, level: 2 },
		{ aisle: 110, bin: 10, level: 1 },
		{ aisle: 111, bin: 15, level: 2 },
		{ aisle: 310, bin: 1, level: 1 },
		{ aisle: 311, bin: 5, level: 2 },
		{ aisle: 312, bin: 10, level: 1 },
		{ aisle: 313, bin: 15, level: 3 },
	];

	const users = IRP_WORKERS.map((w) => ({
		zNumber: w.zNumber,
		firstName: w.firstName,
		lastName: w.lastName,
		pinHash,
		role: 'WORKER' as const,
		departmentId: 'WHS',
	}));

	const assignments: {
		workerZ: string;
		functionCode: string;
		date: Date;
		startTime: Date;
		endTime: Date;
		assignedByZ: string;
	}[] = [];

	const activityRows: {
		userId: string;
		actionType: string;
		functionCode: string;
		timestamp: Date;
		palletId: null;
		locationAisle: number;
		locationBin: number;
		locationLevel: number;
		dept: number;
		class: number;
		item: number;
		details: string | null;
	}[] = [];

	for (const worker of IRP_WORKERS) {
		let shiftCursor = todayMidnight.getTime() + 6 * HOUR; // shift starts at 6 AM

		for (const fn of worker.functions) {
			const rate = GOAL_RATE[fn.code];
			const action = FUNC_ACTION[fn.code];
			if (!rate || !action) continue;

			// Build FunctionAssignment (skip if hours === 0, e.g. worker 12's RP)
			if (fn.hours > 0) {
				const startTime = new Date(shiftCursor);
				const endTime = new Date(shiftCursor + fn.hours * HOUR);
				assignments.push({
					workerZ: worker.zNumber,
					functionCode: fn.code,
					date: todayMidnight,
					startTime,
					endTime,
					assignedByZ,
				});
			}

			// Calculate target count
			let targetCount: number;
			if (fn.hours > 0) {
				targetCount = Math.round(rate * fn.hours * fn.pctGoal);
			} else {
				// Worker 12's RP: 80 puts, no assignment
				targetCount = 80;
			}

			// Build ActivityLog entries spread across the work window
			const windowStart = shiftCursor;
			const windowDuration = (fn.hours > 0 ? fn.hours : 2) * HOUR; // unassigned work: spread across 2h
			const stepMs = Math.floor(windowDuration / Math.max(targetCount, 1));

			if (action === 'PULL') {
				// PULL entries need details.pulled with cartons/pallets
				const isFP = fn.code === 'FP';
				let remaining = targetCount;

				// Generate entries in batches to hit the target count
				let entryIndex = 0;
				while (remaining > 0) {
					const ref = refItems[entryIndex % refItems.length];
					const loc = refLocations[entryIndex % refLocations.length];
					const jitter = randomInt(-Math.floor(stepMs * 0.3), Math.floor(stepMs * 0.3));
					const ts = new Date(windowStart + entryIndex * stepMs + jitter);

					if (isFP) {
						// FP: each entry = 1 pallet pulled, with some cartons
						const cartons = randomInt(10, 30);
						activityRows.push({
							userId: worker.zNumber,
							actionType: 'PULL',
							functionCode: fn.code,
							timestamp: ts,
							palletId: null,
							locationAisle: loc.aisle,
							locationBin: loc.bin,
							locationLevel: loc.level,
							dept: ref.dept,
							class: ref.class,
							item: ref.item,
							details: JSON.stringify({ pulled: { pallets: 1, cartons } }),
						});
						remaining -= 1;
					} else {
						// CA/CF: each entry = a batch of cartons pulled
						const batch = Math.min(remaining, randomInt(3, 8));
						activityRows.push({
							userId: worker.zNumber,
							actionType: 'PULL',
							functionCode: fn.code,
							timestamp: ts,
							palletId: null,
							locationAisle: loc.aisle,
							locationBin: loc.bin,
							locationLevel: loc.level,
							dept: ref.dept,
							class: ref.class,
							item: ref.item,
							details: JSON.stringify({ pulled: { pallets: 0, cartons: batch } }),
						});
						remaining -= batch;
					}
					entryIndex++;
				}
			} else {
				// PUT entries: each row = 1 put (RP counts rows, HP counts rows as locations)
				for (let i = 0; i < targetCount; i++) {
					const ref = refItems[i % refItems.length];
					const loc = refLocations[i % refLocations.length];
					const jitter = randomInt(-Math.floor(stepMs * 0.3), Math.floor(stepMs * 0.3));
					const ts = new Date(windowStart + i * stepMs + jitter);
					activityRows.push({
						userId: worker.zNumber,
						actionType: 'PUT',
						functionCode: fn.code,
						timestamp: ts,
						palletId: null,
						locationAisle: loc.aisle,
						locationBin: loc.bin,
						locationLevel: loc.level,
						dept: ref.dept,
						class: ref.class,
						item: ref.item,
						details: null,
					});
				}
			}

			if (fn.hours > 0) shiftCursor += fn.hours * HOUR;
		}
	}

	return { users, assignments, activityRows };
}

/**
 * Builds one ActivityLog STAGE row per staged location (issue #52), with a realistic
 * timestamp instead of "just now" — SAR's oldest-staged-location age otherwise reads as
 * age-zero for the entire demo dataset, which doesn't look like real usage. Timestamps
 * are random within the last 8 hours, except for 1-2 "outlier" locations per staged
 * aisle seeded further back (1-3 days) for variety, matching how a real aisle would have
 * some long-sitting staged pallets mixed in with recent ones. `userId` is randomized
 * across the seeded demo users, since staging is accessible to every role.
 */
function buildStagingActivityLog(staged: StagedLocation[]) {
	const now = Date.now();
	const HOUR = 60 * 60 * 1000;
	const userPool = ['z002p21', 'z002p22', 'z002p23', 'z002p24', 'z002p25'];

	// Group by aisle so each aisle gets its own 1-2 outliers, not a global pool of them.
	const byAisle = new Map<number, StagedLocation[]>();
	for (const loc of staged) {
		if (!byAisle.has(loc.aisle)) byAisle.set(loc.aisle, []);
		byAisle.get(loc.aisle)!.push(loc);
	}

	const rows: {
		userId: string;
		actionType: string;
		locationAisle: number;
		locationBin: number;
		locationLevel: number;
		details: string;
		timestamp: Date;
	}[] = [];
	for (const locs of byAisle.values()) {
		const outlierCount = Math.min(locs.length, randomInt(1, 2));
		const outlierIndexes = new Set<number>();
		while (outlierIndexes.size < outlierCount) outlierIndexes.add(randomInt(0, locs.length - 1));

		locs.forEach((loc, i) => {
			const timestamp = outlierIndexes.has(i)
				? new Date(now - randomInt(24, 72) * HOUR) // 1-3 days back
				: new Date(now - randomInt(0, 8 * 60 - 1) * 60_000); // last 8 hours
			rows.push({
				userId: randomFrom(userPool),
				actionType: 'STAGE',
				locationAisle: loc.aisle,
				locationBin: loc.bin,
				locationLevel: loc.level,
				details: JSON.stringify({ storageCode: loc.storageCode, size: loc.size }),
				timestamp,
			});
		});
	}
	return rows;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function insertInChunks<T extends object>(
	label: string,
	data: T[],
	chunkSize: number,
	insertFn: (chunk: T[]) => Promise<unknown>
) {
	console.log(`Seeding ${data.length} ${label}...`);
	for (let i = 0; i < data.length; i += chunkSize) {
		await insertFn(data.slice(i, i + chunkSize));
	}
}

/** Entry point: clears all tables and reseeds the full demo dataset from scratch. */
async function main() {
	// Clear all tables in reverse FK order so the seed is safe to re-run
	console.log('Clearing existing data...');
	await prisma.activityLog.deleteMany();
	await prisma.functionAssignment.deleteMany();
	await prisma.rampingOverride.deleteMany();
	await prisma.dailyPlanTarget.deleteMany();
	await prisma.container.deleteMany();
	await prisma.reservation.deleteMany();
	await prisma.pallet.deleteMany();
	await prisma.location.deleteMany();
	await prisma.aisleZoneSetting.deleteMany();
	await prisma.aisleZone.deleteMany();
	await prisma.aisle.deleteMany();
	await prisma.userDepartment.deleteMany();
	await prisma.user.deleteMany();
	await prisma.shiftBreak.deleteMany();
	await prisma.shift.deleteMany();
	await prisma.item.deleteMany();
	await prisma.store.deleteMany();
	await prisma.reasonCodePrefixAllowance.deleteMany();
	await prisma.reasonCodeDomain.deleteMany();
	await prisma.reasonCode.deleteMany();
	await prisma.reasonCodePrefix.deleteMany();
	await prisma.department.deleteMany();
	await prisma.packingZone.deleteMany();
	await prisma.storageCode.deleteMany();
	await prisma.prodGoal.deleteMany();
	await prisma.printer.deleteMany();
	await prisma.workstationAisle.deleteMany();
	await prisma.workstation.deleteMany();

	const PIN_HASH = await bcrypt.hash('1234', 10);
	// Demo desktop-app password, set only on the three desktop-eligible core users below
	// (see shared/roles.ts isDesktopEligible). Matches the hash the
	// 20261116120000_add_user_password_hash migration backfills.
	const DESKTOP_PASSWORD_HASH = await bcrypt.hash('Desktop1234', 10);

	// 1. Lookup tables
	console.log('Seeding lookup tables...');
	// Sizes were only ever inserted by the 20260729034138_add_size_lookup_table migration,
	// so a database built without the migration history (the E2E test DB, #236, which uses
	// `prisma db push`) had none and every Location insert failed its size FK. Same five
	// rows as that migration; skipDuplicates keeps this a no-op on a migrated database.
	// Not in the deleteMany list above: Location/Pallet rows elsewhere still reference them.
	await prisma.size.createMany({ data: SIZES, skipDuplicates: true });
	await prisma.storageCode.createMany({ data: STORAGE_CODES });
	await prisma.packingZone.createMany({ data: PACKING_ZONES });
	await prisma.department.createMany({ data: DEPARTMENTS });
	await prisma.reasonCodePrefix.createMany({ data: REASON_CODE_PREFIXES });
	await prisma.reasonCode.createMany({ data: REASON_CODES });
	await prisma.reasonCodePrefixAllowance.createMany({ data: REASON_CODE_PREFIX_ALLOWANCES });
	await prisma.reasonCodeDomain.createMany({ data: REASON_CODE_DOMAINS });
	await prisma.store.createMany({ data: STORES });
	await prisma.prodGoal.createMany({ data: PROD_GOALS });

	// Shifts (Job/Function Assignment, #145) — before users, who point at them.
	await prisma.shift.createMany({
		data: SHIFTS.map(({ code, daysLabel, startTime, endTime }) => ({
			code,
			daysLabel,
			startTime,
			endTime,
		})),
	});
	await prisma.shiftBreak.createMany({
		data: SHIFTS.flatMap((s) =>
			s.breaks.map((b) => ({ shiftCode: s.code, startTime: b.startTime, endTime: b.endTime }))
		),
	});
	await prisma.printer.createMany({ data: PRINTERS });
	await prisma.workstation.createMany({ data: WORKSTATIONS.map(({ id, name }) => ({ id, name })) });
	await prisma.workstationAisle.createMany({ data: WORKSTATION_AISLES });

	// 2. Users (existing 5 + IRP showcase workers)
	const irpData = buildIrpSeedData(PIN_HASH);
	console.log('Seeding users...');
	await prisma.user.createMany({
		data: [
			{
				zNumber: 'z002p25',
				firstName: 'Robert',
				lastName: 'Breutzmann',
				pinHash: PIN_HASH,
				passwordHash: DESKTOP_PASSWORD_HASH,
				role: 'ADMIN',
				departmentId: 'WHS',
			},
			{
				zNumber: 'z002p24',
				firstName: 'Diana',
				lastName: 'Kowalski',
				pinHash: PIN_HASH,
				passwordHash: DESKTOP_PASSWORD_HASH,
				role: 'MANAGER',
				departmentId: 'IQA',
			},
			{
				zNumber: 'z002p23',
				firstName: 'Marcus',
				lastName: 'Webb',
				pinHash: PIN_HASH,
				passwordHash: DESKTOP_PASSWORD_HASH,
				role: 'LEAD',
				departmentId: 'WHS',
			},
			// No home shift: a floor demo user, kept off the desktop roster and Team Prod Summary
			// (direct instruction 2026-11-17) — as an IM she would otherwise be a B1 team member.
			{
				zNumber: 'z002p22',
				firstName: 'Sarah',
				lastName: 'Okafor',
				pinHash: PIN_HASH,
				role: 'IM',
				departmentId: 'WHS',
				homeShiftCode: null,
			},
			{
				zNumber: 'z002p21',
				firstName: 'Tyler',
				lastName: 'Hennessey',
				pinHash: PIN_HASH,
				role: 'WORKER',
				departmentId: 'INB',
			},
			...irpData.users,
			// Roman demo roster (#145): emperors are OMs/LWWs with desktop access.
			...ROMAN_ROSTER.map((p) => ({
				zNumber: p.zNumber,
				firstName: p.firstName,
				lastName: p.lastName,
				pinHash: PIN_HASH,
				passwordHash: p.role === 'WORKER' ? null : DESKTOP_PASSWORD_HASH,
				role: p.role,
				departmentId: 'WHS',
				homeShiftCode: p.homeShiftCode,
			})),
		].map((u) => ({ homeShiftCode: 'B1', ...u })), // everyone else works B1, as the migration sets
	});

	// Ramping workers for Job/Function Assignment's RAMP badge (#145), open-ended.
	await prisma.rampingOverride.createMany({
		data: ROMAN_RAMPING.map(([workerZ, functionCode, percent]) => ({
			workerZ,
			functionCode,
			percent,
			startDate: new Date(ROMAN_RAMPING_START),
			setByZ: 'z002p25',
		})),
	});

	// 3. Items
	// requiresExpirationDate is a real per-DPCI setting (not derived from Storage Code at
	// runtime), but the food Storage Codes (FD/NF/RF — see seed-reference.md) are a
	// reasonable default population for this demo dataset's ~200 items rather than hand-
	// flagging each one individually.
	const FOOD_STORAGE_CODES = ['FD', 'NF', 'RF'];
	await insertInChunks(
		'items',
		ITEMS.map(({ retailPrice, cost, ...rest }) => ({
			...rest,
			retailPrice: String(retailPrice),
			cost: String(cost),
			requiresExpirationDate: FOOD_STORAGE_CODES.includes(rest.storageCode),
			unitWeight: randomUnitWeight(),
		})),
		100,
		(chunk) =>
			prisma.item.createMany({
				data: chunk as Parameters<typeof prisma.item.createMany>[0]['data'],
			})
	);

	// 4. Locations + Pallets
	const { locations, pallets, staged } = buildLocationsAndPallets();

	await insertInChunks('locations', locations, 500, (chunk) =>
		prisma.location.createMany({ data: chunk })
	);

	// 4a. Aisle structure (Location Setup, #143) — derived from the locations just built,
	// the same way the 20261116130000_location_setup migration backfills a live DB.
	const structure = buildAisleStructure(locations);
	await prisma.aisle.createMany({ data: structure.aisles });
	await prisma.aisleZone.createMany({ data: structure.zones });
	await insertInChunks('aisle zone settings', structure.settings, 500, (chunk) =>
		prisma.aisleZoneSetting.createMany({ data: chunk })
	);

	// 4b. Staging activity log (issue #52) — gives SAR realistic "staged since" ages
	// instead of every seeded staged location reading as age-zero.
	await insertInChunks(
		'staging activity log entries',
		buildStagingActivityLog(staged),
		500,
		(chunk) => prisma.activityLog.createMany({ data: chunk })
	);

	// 4c. Multi-occupant locations (issue #87 / LII v1.6.9) — 10 locations get a 2nd
	// pallet, 10 get 3 more (4 total), each with a distinct DPCI. See that function's doc
	// comment for the full rationale.
	const multiOccupancyPallets = addMultiOccupancyPallets(pallets);
	pallets.push(...multiOccupancyPallets);
	console.log(
		`  Multi-occupant locations: ${multiOccupancyPallets.length} extra pallets across 20 locations`
	);

	await insertInChunks('pallets', pallets, 500, (chunk) =>
		prisma.pallet.createMany({ data: chunk })
	);

	// 4d. Put Pending pallets (direct instruction) — at least PENDING_PALLETS_PER_COMBO for
	// every distinct (Storage Code, Size) combo, so the Pallet ID Demo Scanner's by-status
	// popup always has real matching data, not just whatever combos happened to get one.
	const pendingPallets = buildPendingPallets(locations);
	await insertInChunks('put pending pallets', pendingPallets, 500, (chunk) =>
		prisma.pallet.createMany({ data: chunk })
	);

	// 5. Containers — handful across first few stored pallets, varying statuses
	console.log('Seeding containers...');
	const today = new Date();
	const batchToday = julianDate(today);
	const purgeDate = new Date(today.getTime() + 7 * 86_400_000);
	const pastPurge = new Date(today.getTime() - 1 * 86_400_000); // expired yesterday

	const containerPallets = pallets.slice(0, 8);
	const containerStatuses = [
		'AVAILABLE',
		'AVAILABLE',
		'AVAILABLE',
		'PRINTED',
		'PULLED',
		'PULLED',
		'CANCELED',
		'PURGED',
	];
	const store = STORES[0];

	const containerData = containerPallets.map((p, i) => {
		const isPurged = containerStatuses[i] === 'PURGED';
		const qty = randomInt(1, Math.max(1, p.currentCartons - 1));
		// Determine pull function from location attributes seeded above.
		// The pallet's location level and size aren't directly on the pallet row here,
		// so default to CA (most common); seed-containers.ts applies the full rule set.
		return {
			cid: genCid(store.id, p.dept, p.class, p.item, p.pid, batchToday),
			pid: p.pid,
			dept: p.dept,
			class: p.class,
			item: p.item,
			palletQuantity: 0,
			cartonQuantity: qty,
			sspQuantity: 0,
			batchDate: batchToday,
			purgeDate: isPurged ? pastPurge : purgeDate,
			destinationStore: store.id,
			status: containerStatuses[i],
			pullFunction: 'CA',
		};
	});

	await prisma.container.createMany({ data: containerData });

	// 6. IRP showcase data (#208) — FunctionAssignments + ActivityLog entries for the 7
	// demo workers. Must come after users (step 2) and items (step 3, for FK refs).
	console.log('Seeding IRP showcase data (#208)...');
	await prisma.functionAssignment.createMany({ data: irpData.assignments });
	console.log(`  FunctionAssignments: ${irpData.assignments.length}`);
	await insertInChunks('IRP activity log entries', irpData.activityRows, 500, (chunk) =>
		prisma.activityLog.createMany({ data: chunk })
	);

	// 7. Team Prod demo production (#147 follow-up) — the Roman roster's timelines and
	// output for today's shifts, up to now. Must come after users, shifts, goals and ramping.
	console.log('Seeding Team Prod demo production...');
	const teamProd = await seedTeamProdDemo(prisma);
	console.log(
		`  Roster timeline rows: ${teamProd.assignmentsCreated}, activity rows: ${teamProd.activityRows}`
	);

	console.log('Seed complete.');
	console.log(`  Locations: ${locations.length}`);
	console.log(`  Pallets:   ${pallets.length}`);
	console.log(`  Containers: ${containerData.length}`);
	console.log(`  IRP workers: ${irpData.users.length}`);
	console.log(`  IRP activity rows: ${irpData.activityRows.length}`);
}

main()
	.catch(console.error)
	.finally(() => prisma.$disconnect());

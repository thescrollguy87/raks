jest.mock("../src/config/prisma", () => ({
  shiftAssignment: { findFirst: jest.fn(), findMany: jest.fn() },
  officeLocation: { findMany: jest.fn() },
}));

const prisma = require("../src/config/prisma");
const attendanceRepo = require("../src/repositories/attendanceRepository");
const officeLocationRepo = require("../src/repositories/officeLocationRepository");

// Roster.stationId and OfficeLocation.stationId are both required (non-
// nullable) scalar columns, so Prisma's generated filter type for them
// rejects `null` outright with a PrismaClientValidationError — it isn't
// treated as an ordinary "no match" the way it would be for an optional
// field. User.stationId, by contrast, IS optional (e.g. a multi-station
// manager or super-admin account), so any caller passing that straight
// through as a filter value crashes instead of simply finding nothing.
// This reproduced as a real "Internal server error" on the Attendance
// page's "My Attendance" tab for any such user.
describe("attendanceRepository — stationless caller (User.stationId === null)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("findScheduledShift resolves to null without querying Prisma", async () => {
    const result = await attendanceRepo.findScheduledShift("user-1", null, new Date("2026-12-01"));
    expect(result).toBeNull();
    expect(prisma.shiftAssignment.findFirst).not.toHaveBeenCalled();
  });

  it("findScheduledShiftsForRange resolves to [] without querying Prisma", async () => {
    const result = await attendanceRepo.findScheduledShiftsForRange(
      "user-1", null, new Date("2026-12-01"), new Date("2026-12-31")
    );
    expect(result).toEqual([]);
    expect(prisma.shiftAssignment.findMany).not.toHaveBeenCalled();
  });

  it("still queries Prisma normally when stationId is actually set", async () => {
    prisma.shiftAssignment.findFirst.mockResolvedValue({ shiftDefId: "sd-1" });
    prisma.shiftAssignment.findMany.mockResolvedValue([{ shiftDate: new Date("2026-12-01") }]);

    const one = await attendanceRepo.findScheduledShift("user-1", "station-1", new Date("2026-12-01"));
    expect(one).toEqual({ shiftDefId: "sd-1" });
    expect(prisma.shiftAssignment.findFirst).toHaveBeenCalledTimes(1);

    const many = await attendanceRepo.findScheduledShiftsForRange(
      "user-1", "station-1", new Date("2026-12-01"), new Date("2026-12-31")
    );
    expect(many).toHaveLength(1);
    expect(prisma.shiftAssignment.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("officeLocationRepository — stationless caller (User.stationId === null)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("listActiveForStation resolves to [] without querying Prisma", async () => {
    const result = await officeLocationRepo.listActiveForStation(null);
    expect(result).toEqual([]);
    expect(prisma.officeLocation.findMany).not.toHaveBeenCalled();
  });

  it("still queries Prisma normally when stationId is actually set", async () => {
    prisma.officeLocation.findMany.mockResolvedValue([{ id: "loc-1" }]);
    const result = await officeLocationRepo.listActiveForStation("station-1");
    expect(result).toEqual([{ id: "loc-1" }]);
    expect(prisma.officeLocation.findMany).toHaveBeenCalledTimes(1);
  });
});

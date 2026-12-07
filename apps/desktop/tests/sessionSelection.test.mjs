import assert from "node:assert/strict";
import test from "node:test";
import { bulkOutcome, countSessions, pickRange, prunePicks, togglePick } from "../src/sessionSelection.ts";

const listed = ["a", "b", "c", "d", "e"];

test("toggling ticks a session and unticks it again, leaving the original set alone", () => {
  const none = new Set();
  const one = togglePick(none, "a");
  assert.deepEqual([...one], ["a"]);
  assert.equal(none.size, 0);
  assert.deepEqual([...togglePick(one, "b")], ["a", "b"]);
  assert.deepEqual([...togglePick(one, "a")], []);
});

test("a range runs between two rows in listed order, whichever was clicked first", () => {
  assert.deepEqual(pickRange(listed, "b", "d"), ["b", "c", "d"]);
  assert.deepEqual(pickRange(listed, "d", "b"), ["b", "c", "d"]);
  assert.deepEqual(pickRange(listed, "c", "c"), ["c"]);
});

test("a range without a usable start is the clicked row alone", () => {
  assert.deepEqual(pickRange(listed, null, "c"), ["c"]);
  assert.deepEqual(pickRange(listed, "gone", "c"), ["c"]);
  assert.deepEqual(pickRange(listed, "a", "gone"), []);
});

test("sessions that are no longer listed drop out of the selection", () => {
  const picked = new Set(["a", "c", "gone"]);
  assert.deepEqual([...prunePicks(picked, listed)], ["a", "c"]);
  assert.deepEqual([...prunePicks(picked, [])], []);
});

test("pruning keeps the same set when nothing dropped, so it doesn't cause a re-render", () => {
  const picked = new Set(["a", "c"]);
  assert.equal(prunePicks(picked, listed), picked);
  const none = new Set();
  assert.equal(prunePicks(none, []), none);
});

test("bulk outcomes say how many worked and why the rest didn't", () => {
  assert.equal(countSessions(1), "1 session");
  assert.equal(countSessions(4), "4 sessions");
  assert.equal(bulkOutcome("Stopped", 3, 0), "Stopped 3 sessions");
  assert.equal(bulkOutcome("Removed", 1, 0), "Removed 1 session");
  assert.equal(bulkOutcome("Removed", 3, 1, "Session not found"), "Removed 2 of 3 sessions; 1 couldn't be: Session not found");
  assert.equal(bulkOutcome("Stopped", 2, 2, "no daemon"), "2 sessions couldn't be stopped: no daemon");
  assert.equal(bulkOutcome("Stopped", 1, 1), "1 session couldn't be stopped");
});

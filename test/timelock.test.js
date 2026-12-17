const { expect } = require("chai");
const { ethers } = require("hardhat");

const DAY = 86400;
const HOUR = 3600;
const ESCAPE = 7 * DAY;
const GRACE = 30 * DAY;

async function increaseTime(seconds) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

const sel = (sig) => ethers.id(sig).slice(0, 10);

// `setValue` is allowed with the default delay (2 days) and a proof
const setValueConfig = (target) => ({ target, selector: sel("setValue(uint256)"), delay: 2 * DAY, trustlineRequired: true });

describe("TrustlinedTimelockController", function () {
  async function deploy({
    configs = (target) => [setValueConfig(target)],
    minDelay = HOUR,
    defaultDelay = 2 * DAY,
    openExecution = false,
  } = {}) {
    const [deployer, proposer, executor, stranger, canceller] = await ethers.getSigners();

    const engine = await (await ethers.getContractFactory("MockValidationEngine")).deploy();
    await engine.waitForDeployment();
    await (await engine.initialize(deployer.address)).wait();

    // The target's admin is the timelock: predict its address (next deployment from deployer)
    const nonce = await ethers.provider.getTransactionCount(deployer.address);
    const timelockAddress = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
    const target = await (await ethers.getContractFactory("TestTimelockTarget")).deploy(timelockAddress);
    await target.waitForDeployment();

    const timelock = await (await ethers.getContractFactory("TrustlinedTimelockController")).deploy(
      minDelay, // floor
      defaultDelay, // default
      ESCAPE, // no proof needed from this delay on
      GRACE, // ready operations expire after it
      [proposer.address],
      [openExecution ? ethers.ZeroAddress : executor.address],
      [canceller.address],
      configs(await target.getAddress()),
      ethers.ZeroAddress,
      await engine.getAddress(), // shares the engine: deployed by its admin
      ethers.ZeroAddress
    );
    await timelock.waitForDeployment();
    expect(await timelock.getAddress()).to.equal(timelockAddress);

    return { deployer, proposer, executor, stranger, canceller, engine, target, timelock };
  }

  const unpauseConfig = (target) => [
    setValueConfig(target),
    { target, selector: sel("unpause()"), delay: HOUR, trustlineRequired: false },
  ];

  function op(target, data, delay, salt = ethers.ZeroHash) {
    return [target, 0, data, ethers.ZeroHash, salt, delay];
  }

  it("refuses an operation that is not configured, even on the escape delay", async function () {
    const { proposer, target, timelock } = await deploy({ configs: unpauseConfig });
    const t = await target.getAddress();
    const pause = new ethers.Interface(["function pause()"]).encodeFunctionData("pause");
    const unpause = target.interface.encodeFunctionData("unpause");

    await expect(timelock.getOperationRequirements(t, pause)).to.be.revertedWithCustomError(
      timelock,
      "TimelockOperationNotConfigured"
    );
    for (const delay of [2 * DAY, ESCAPE]) {
      await expect(timelock.connect(proposer).schedule(...op(t, pause, delay))).to.be.revertedWithCustomError(
        timelock,
        "TimelockOperationNotConfigured"
      );
      await expect(
        timelock.connect(proposer).scheduleBatch([t, t], [0, 0], [unpause, pause], ethers.ZeroHash, ethers.ZeroHash, delay)
      ).to.be.revertedWithCustomError(timelock, "TimelockOperationNotConfigured");
    }
    // Plain transfers too (selector 0)
    await expect(timelock.connect(proposer).schedule(...op(t, "0x", ESCAPE))).to.be.revertedWithCustomError(
      timelock,
      "TimelockOperationNotConfigured"
    );
  });

  it("allows an operation through the timelock, on the default delay, and takes it off the same way", async function () {
    const { proposer, executor, target, timelock } = await deploy({ configs: () => [] });
    const self = await timelock.getAddress();
    const t = await target.getAddress();
    const data = target.interface.encodeFunctionData("setValue", [5]);
    const allow = timelock.interface.encodeFunctionData("setOperationConfig", [t, sel("setValue(uint256)"), HOUR, true]);
    const disallow = timelock.interface.encodeFunctionData("clearOperationConfig", [t, sel("setValue(uint256)")]);

    expect(await timelock.getOperationRequirements(self, allow)).to.deep.equal([BigInt(2 * DAY), true]);
    await (await timelock.connect(proposer).schedule(...op(self, allow, 2 * DAY))).wait();
    await increaseTime(2 * DAY);
    await (await timelock.connect(executor).execute(...op(self, allow, 2 * DAY).slice(0, 5))).wait();
    expect(await timelock.getOperationRequirements(t, data)).to.deep.equal([BigInt(HOUR), true]);

    // Taking it off needs its current delay (at least the default delay, as any operation on the timelock)
    expect(await timelock.getOperationRequirements(self, disallow)).to.deep.equal([BigInt(2 * DAY), true]);
    await (await timelock.connect(proposer).schedule(...op(self, disallow, 2 * DAY))).wait();
    await increaseTime(2 * DAY);
    await (await timelock.connect(executor).execute(...op(self, disallow, 2 * DAY).slice(0, 5))).wait();
    await expect(timelock.connect(proposer).schedule(...op(t, data, ESCAPE))).to.be.revertedWithCustomError(
      timelock,
      "TimelockOperationNotConfigured"
    );
  });

  it("needs a Trustline proof and its delay for a configured operation", async function () {
    const { proposer, executor, engine, target, timelock } = await deploy();
    const data = target.interface.encodeFunctionData("setValue", [42]);
    const t = await target.getAddress();

    expect(await timelock.getOperationRequirements(t, data)).to.deep.equal([BigInt(2 * DAY), true]);
    await expect(timelock.connect(proposer).schedule(...op(t, data, DAY))).to.be.revertedWithCustomError(
      timelock,
      "TimelockDelayTooShort"
    );

    await (await engine.setShouldPass(false)).wait();
    await expect(timelock.connect(proposer).schedule(...op(t, data, 2 * DAY))).to.be.revertedWith("Not compliant");

    await (await engine.setShouldPass(true)).wait();
    await (await timelock.connect(proposer).schedule(...op(t, data, 2 * DAY))).wait();
    await increaseTime(2 * DAY);
    await (await timelock.connect(executor).execute(...op(t, data, 2 * DAY).slice(0, 5))).wait();
    expect(await target.value()).to.equal(42n);
  });

  it("schedules a configured operation without Trustline, with its own delay", async function () {
    const { proposer, executor, engine, target, timelock } = await deploy({ configs: unpauseConfig });
    const data = target.interface.encodeFunctionData("unpause");
    const t = await target.getAddress();

    // Works while the engine rejects everything (e.g. paused)
    await (await engine.setShouldPass(false)).wait();
    expect(await timelock.getOperationRequirements(t, data)).to.deep.equal([BigInt(HOUR), false]);
    await (await timelock.connect(proposer).schedule(...op(t, data, HOUR))).wait();
    await increaseTime(HOUR);
    await (await timelock.connect(executor).execute(...op(t, data, HOUR).slice(0, 5))).wait();
    expect(await target.paused()).to.equal(false);
  });

  it("expires a ready operation that is not executed within the grace period", async function () {
    const { proposer, executor, target, timelock } = await deploy({ configs: unpauseConfig });
    const t = await target.getAddress();
    const data = target.interface.encodeFunctionData("unpause");
    const call = op(t, data, HOUR).slice(0, 5);
    const id = await timelock.hashOperation(...call);
    const schedule = async () => {
      await (await timelock.connect(proposer).schedule(...op(t, data, HOUR))).wait();
      return Number(await timelock.getTimestamp(id));
    };
    const nextBlockAt = (timestamp) => ethers.provider.send("evm_setNextBlockTimestamp", [timestamp]);
    expect(await timelock.getGracePeriod()).to.equal(BigInt(GRACE));

    // Expired: neither executed nor cancelled any more, as if it had never been scheduled
    expect(await timelock.getExpiration(id)).to.equal(0n);
    let ready = await schedule();
    expect(await timelock.getExpiration(id)).to.equal(BigInt(ready + GRACE));
    await nextBlockAt(ready + GRACE + 1);
    await expect(timelock.connect(executor).execute(...call)).to.be.revertedWithCustomError(
      timelock,
      "TimelockUnexpectedOperationState"
    );
    expect(await timelock.getOperationState(id)).to.equal(0n); // Unset
    expect(await timelock.isOperationPending(id)).to.equal(false);
    expect(await timelock.getExpiration(id)).to.equal(0n);
    await expect(timelock.connect(proposer).cancel(id)).to.be.revertedWithCustomError(
      timelock,
      "TimelockUnexpectedOperationState"
    );

    // It can be scheduled again, with its delay, and executed until the end of the grace period
    ready = await schedule();
    await expect(timelock.connect(executor).execute(...call)).to.be.revertedWithCustomError(
      timelock,
      "TimelockUnexpectedOperationState"
    );
    await nextBlockAt(ready + GRACE);
    await (await timelock.connect(executor).execute(...call)).wait();
    expect(await target.paused()).to.equal(false);

    // An executed operation stays done
    await increaseTime(2 * GRACE);
    expect(await timelock.isOperationDone(id)).to.equal(true);
  });

  it("expires batches, and what waits for an expired operation", async function () {
    const { proposer, executor, target, timelock } = await deploy({ configs: unpauseConfig });
    const t = await target.getAddress();
    const unpause = target.interface.encodeFunctionData("unpause");
    const batch = [[t], [0], [unpause], ethers.ZeroHash, ethers.ZeroHash];
    await (await timelock.connect(proposer).scheduleBatch(...batch, HOUR)).wait();
    const batchId = await timelock.hashOperationBatch(...batch);

    await increaseTime(GRACE + 2 * HOUR);
    await expect(timelock.connect(executor).executeBatch(...batch)).to.be.revertedWithCustomError(
      timelock,
      "TimelockUnexpectedOperationState"
    );
    await (await timelock.connect(proposer).schedule(t, 0, unpause, batchId, ethers.ZeroHash, HOUR)).wait();
    await increaseTime(HOUR);
    await expect(timelock.connect(executor).execute(t, 0, unpause, batchId, ethers.ZeroHash)).to.be.revertedWithCustomError(
      timelock,
      "TimelockUnexecutedPredecessor"
    );

    // Scheduled again, the batch runs until the end of its grace period, then what waited for it
    await (await timelock.connect(proposer).scheduleBatch(...batch, HOUR)).wait();
    const ready = Number(await timelock.getTimestamp(batchId));
    expect(await timelock.getExpiration(batchId)).to.equal(BigInt(ready + GRACE));
    await increaseTime(HOUR);
    await (await timelock.connect(executor).executeBatch(...batch)).wait();
    await (await timelock.connect(executor).execute(t, 0, unpause, batchId, ethers.ZeroHash)).wait();
  });

  it("changes the grace period through the timelock, for the operations scheduled afterwards only", async function () {
    const { proposer, executor, target, timelock } = await deploy({ configs: unpauseConfig });
    const self = await timelock.getAddress();
    const t = await target.getAddress();
    const data = target.interface.encodeFunctionData("unpause");
    const salt = (n) => ethers.zeroPadValue(ethers.toBeHex(n), 32);
    const schedule = async (n) => {
      await (await timelock.connect(proposer).schedule(...op(t, data, HOUR, salt(n)))).wait();
      const id = await timelock.hashOperation(...op(t, data, HOUR, salt(n)).slice(0, 5));
      return { id, ready: await timelock.getTimestamp(id) };
    };
    const setGracePeriod = async (period) => {
      const call = timelock.interface.encodeFunctionData("setGracePeriod", [period]);
      expect(await timelock.getOperationRequirements(self, call)).to.deep.equal([BigInt(2 * DAY), true]);
      await (await timelock.connect(proposer).schedule(...op(self, call, 2 * DAY))).wait();
      await increaseTime(2 * DAY);
      return timelock.connect(executor).execute(...op(self, call, 2 * DAY).slice(0, 5));
    };
    await expect(timelock.connect(proposer).setGracePeriod(60 * DAY)).to.be.revertedWithCustomError(
      timelock,
      "TimelockUnauthorizedSelfCall"
    );

    // Lengthening it does not revive an expired operation
    const expired = await schedule(1);
    await increaseTime(HOUR + GRACE);
    await expect(setGracePeriod(60 * DAY)).to.emit(timelock, "GracePeriodChange").withArgs(GRACE, 60 * DAY);
    expect(await timelock.getGracePeriod()).to.equal(BigInt(60 * DAY));
    expect(await timelock.getOperationState(expired.id)).to.equal(0n); // Unset

    // Shortening it does not shorten an operation already scheduled
    const before = await schedule(2);
    await (await setGracePeriod(7 * DAY)).wait();
    const after = await schedule(3);
    expect(await timelock.getExpiration(before.id)).to.equal(before.ready + BigInt(60 * DAY));
    expect(await timelock.getExpiration(after.id)).to.equal(after.ready + BigInt(7 * DAY));
    await increaseTime(8 * DAY);
    expect(await timelock.isOperationReady(before.id)).to.equal(true);
    expect(await timelock.isOperationReady(after.id)).to.equal(false);

    // Too short, it could block the timelock for good
    await expect(setGracePeriod(7 * DAY - 1)).to.be.revertedWithCustomError(timelock, "TimelockInvalidGracePeriod");

    // Huge, it means no expiration
    await (await setGracePeriod(ethers.MaxUint256)).wait();
    const forever = await schedule(4);
    expect(await timelock.getExpiration(forever.id)).to.equal(ethers.MaxUint256);
    await increaseTime(HOUR);
    expect(await timelock.isOperationReady(forever.id)).to.equal(true);
  });

  it("refuses a grace period below the minimum at deployment", async function () {
    const { engine, timelock } = await deploy();
    const factory = await ethers.getContractFactory("TrustlinedTimelockController");
    await expect(
      factory.deploy(HOUR, DAY, ESCAPE, 7 * DAY - 1, [], [], [], [], ethers.ZeroAddress, await engine.getAddress(), ethers.ZeroAddress)
    ).to.be.revertedWithCustomError(timelock, "TimelockInvalidGracePeriod");
  });

  it("takes the longest delay of a batch and requires Trustline if any call does", async function () {
    const { proposer, engine, target, timelock } = await deploy({ configs: unpauseConfig });
    const t = await target.getAddress();
    const unpause = target.interface.encodeFunctionData("unpause");
    const setValue = target.interface.encodeFunctionData("setValue", [1]);

    await (await engine.setShouldPass(false)).wait();
    await expect(
      timelock.connect(proposer).scheduleBatch([t, t], [0, 0], [unpause, setValue], ethers.ZeroHash, ethers.ZeroHash, 2 * DAY)
    ).to.be.revertedWith("Not compliant");
    await (await engine.setShouldPass(true)).wait();
    await expect(
      timelock.connect(proposer).scheduleBatch([t, t], [0, 0], [unpause, setValue], ethers.ZeroHash, ethers.ZeroHash, HOUR)
    ).to.be.revertedWithCustomError(timelock, "TimelockDelayTooShort");
    await (
      await timelock
        .connect(proposer)
        .scheduleBatch([t, t], [0, 0], [unpause, setValue], ethers.ZeroHash, ethers.ZeroHash, 2 * DAY)
    ).wait();
  });

  it("requires Trustline and the default delay on itself, and cannot be configured for itself", async function () {
    const { proposer, engine, timelock } = await deploy();
    const self = await timelock.getAddress();
    const data = timelock.interface.encodeFunctionData("setDefaultDelay", [DAY]);

    expect(await timelock.getOperationRequirements(self, data)).to.deep.equal([BigInt(2 * DAY), true]);
    await (await engine.setShouldPass(false)).wait();
    await expect(timelock.connect(proposer).schedule(...op(self, data, 2 * DAY))).to.be.revertedWith("Not compliant");

    const [deployer] = await ethers.getSigners();
    const factory = await ethers.getContractFactory("TrustlinedTimelockController");
    const nonce = await ethers.provider.getTransactionCount(deployer.address);
    const predicted = ethers.getCreateAddress({ from: deployer.address, nonce });
    await expect(
      factory.deploy(HOUR, DAY, ESCAPE, GRACE, [], [], [],
        [{ target: predicted, selector: "0x12345678", delay: 0, trustlineRequired: false }],
        ethers.ZeroAddress, await engine.getAddress(), ethers.ZeroAddress)
    ).to.be.revertedWithCustomError(timelock, "TimelockSelfOperationNotConfigurable");
  });

  it("needs the current delay of an operation to reconfigure it", async function () {
    const { proposer, target, timelock } = await deploy({
      configs: (t) => [{ target: t, selector: sel("setValue(uint256)"), delay: 7 * DAY, trustlineRequired: true }],
    });
    const self = await timelock.getAddress();
    const t = await target.getAddress();
    const lower = timelock.interface.encodeFunctionData("setOperationConfig", [t, sel("setValue(uint256)"), HOUR, false]);

    expect(await timelock.getOperationRequirements(self, lower)).to.deep.equal([BigInt(7 * DAY), true]);
    await expect(timelock.connect(proposer).schedule(...op(self, lower, 2 * DAY))).to.be.revertedWithCustomError(
      timelock,
      "TimelockDelayTooShort"
    );
    await (await timelock.connect(proposer).schedule(...op(self, lower, 7 * DAY))).wait();
  });

  it("lets a proposer cancel without Trustline, and refuses other accounts", async function () {
    const { proposer, stranger, engine, target, timelock } = await deploy();
    const t = await target.getAddress();
    const data = target.interface.encodeFunctionData("setValue", [7]);

    await expect(timelock.connect(stranger).schedule(...op(t, data, 2 * DAY))).to.be.revertedWithCustomError(
      timelock,
      "AccessControlUnauthorizedAccount"
    );
    await (await timelock.connect(proposer).schedule(...op(t, data, 2 * DAY))).wait();
    const id = await timelock.hashOperation(...op(t, data, 2 * DAY).slice(0, 5));

    await (await engine.setShouldPass(false)).wait();
    await (await timelock.connect(proposer).cancel(id)).wait();
    expect(await timelock.isOperation(id)).to.equal(false);
  });

  it("refuses self-administration calls that do not come from the timelock", async function () {
    const { stranger, target, timelock } = await deploy();
    await expect(timelock.connect(stranger).setDefaultDelay(DAY)).to.be.revertedWithCustomError(
      timelock,
      "TimelockUnauthorizedSelfCall"
    );
    await expect(
      timelock.connect(stranger).setOperationConfig(await target.getAddress(), "0x12345678", 0, false)
    ).to.be.revertedWithCustomError(timelock, "TimelockUnauthorizedSelfCall");
    await expect(timelock.connect(stranger).setEscapeDelay(ESCAPE)).to.be.revertedWithCustomError(
      timelock,
      "TimelockUnauthorizedSelfCall"
    );
    await expect(
      timelock.connect(stranger).clearOperationConfig(await target.getAddress(), "0x12345678")
    ).to.be.revertedWithCustomError(timelock, "TimelockUnauthorizedSelfCall");
    await expect(timelock.connect(stranger).updateDelay(0)).to.be.revertedWithCustomError(
      timelock,
      "TimelockUnauthorizedCaller"
    );
  });

  it("keeps the admin role with the timelock alone", async function () {
    const { proposer, executor, stranger, timelock } = await deploy();
    const self = await timelock.getAddress();
    const ADMIN = await timelock.DEFAULT_ADMIN_ROLE();
    const PROPOSER = await timelock.PROPOSER_ROLE();

    // A grant of the admin role can be scheduled on the default delay, but never runs: otherwise the new admin
    // would grant and revoke roles at once
    const grant = timelock.interface.encodeFunctionData("grantRole", [ADMIN, stranger.address]);
    await (await timelock.connect(proposer).schedule(...op(self, grant, 2 * DAY))).wait();
    await increaseTime(2 * DAY);
    await expect(
      timelock.connect(executor).execute(...op(self, grant, 2 * DAY).slice(0, 5))
    ).to.be.revertedWithCustomError(timelock, "TimelockAdminRoleLocked");

    // Nor can the timelock lose it (it would freeze its roles)
    for (const data of [
      timelock.interface.encodeFunctionData("revokeRole", [ADMIN, self]),
      timelock.interface.encodeFunctionData("renounceRole", [ADMIN, self]),
    ]) {
      await (await timelock.connect(proposer).schedule(...op(self, data, 2 * DAY))).wait();
      await increaseTime(2 * DAY);
      await expect(
        timelock.connect(executor).execute(...op(self, data, 2 * DAY).slice(0, 5))
      ).to.be.revertedWithCustomError(timelock, "TimelockAdminRoleLocked");
    }
    expect(await timelock.hasRole(ADMIN, self)).to.equal(true);
    expect(await timelock.hasRole(ADMIN, stranger.address)).to.equal(false);

    // Other roles still change through the timelock
    const addProposer = timelock.interface.encodeFunctionData("grantRole", [PROPOSER, stranger.address]);
    await (await timelock.connect(proposer).schedule(...op(self, addProposer, 2 * DAY))).wait();
    await increaseTime(2 * DAY);
    await (await timelock.connect(executor).execute(...op(self, addProposer, 2 * DAY).slice(0, 5))).wait();
    expect(await timelock.hasRole(PROPOSER, stranger.address)).to.equal(true);
  });

  it("takes its cancellers in its constructor: they veto but cannot schedule", async function () {
    const { proposer, canceller, target, timelock } = await deploy();
    const t = await target.getAddress();
    const data = target.interface.encodeFunctionData("setValue", [7]);

    expect(await timelock.hasRole(await timelock.CANCELLER_ROLE(), canceller.address)).to.equal(true);
    await expect(timelock.connect(canceller).schedule(...op(t, data, 2 * DAY))).to.be.revertedWithCustomError(
      timelock,
      "AccessControlUnauthorizedAccount"
    );
    await (await timelock.connect(proposer).schedule(...op(t, data, 2 * DAY))).wait();
    const id = await timelock.hashOperation(...op(t, data, 2 * DAY).slice(0, 5));
    await (await timelock.connect(canceller).cancel(id)).wait();
    expect(await timelock.isOperation(id)).to.equal(false);
  });

  it("makes every operation wait at least the floor, even when it is raised above the default", async function () {
    const { proposer, executor, target, timelock } = await deploy({ configs: unpauseConfig });
    const self = await timelock.getAddress();
    const t = await target.getAddress();
    const raise = timelock.interface.encodeFunctionData("updateDelay", [3 * DAY]);

    await (await timelock.connect(proposer).schedule(...op(self, raise, 2 * DAY))).wait();
    await increaseTime(2 * DAY);
    await (await timelock.connect(executor).execute(...op(self, raise, 2 * DAY).slice(0, 5))).wait();
    expect(await timelock.getMinDelay()).to.equal(BigInt(3 * DAY));

    // Operations configured with 1 hour or 2 days, and self operations, all wait 3 days now
    const unpause = target.interface.encodeFunctionData("unpause");
    const setValue = target.interface.encodeFunctionData("setValue", [1]);
    expect(await timelock.getOperationRequirements(t, unpause)).to.deep.equal([BigInt(3 * DAY), false]);
    expect(await timelock.getOperationRequirements(t, setValue)).to.deep.equal([BigInt(3 * DAY), true]);
    expect((await timelock.getOperationRequirements(self, raise))[0]).to.equal(BigInt(3 * DAY));
    await expect(timelock.connect(proposer).schedule(...op(t, unpause, HOUR))).to.be.revertedWithCustomError(
      timelock,
      "TimelockDelayTooShort"
    );
  });

  it("schedules any configured operation without a proof on the escape delay, under the cancellers' veto", async function () {
    const { proposer, executor, stranger, engine, target, timelock } = await deploy({ configs: unpauseConfig });
    const t = await target.getAddress();
    const data = target.interface.encodeFunctionData("setValue", [9]);
    expect(await timelock.getEscapeDelay()).to.equal(BigInt(ESCAPE));

    // The engine rejects every proof (e.g. paused, or its registry gone)
    await (await engine.setShouldPass(false)).wait();
    await expect(timelock.connect(proposer).schedule(...op(t, data, ESCAPE - 1))).to.be.revertedWith("Not compliant");
    await expect(timelock.connect(stranger).schedule(...op(t, data, ESCAPE))).to.be.revertedWithCustomError(
      timelock,
      "AccessControlUnauthorizedAccount"
    );

    // A proposer (also a canceller) can veto it
    await (await timelock.connect(proposer).schedule(...op(t, data, ESCAPE))).wait();
    const id = await timelock.hashOperation(...op(t, data, ESCAPE).slice(0, 5));
    await (await timelock.connect(proposer).cancel(id)).wait();
    expect(await timelock.isOperation(id)).to.equal(false);

    // Otherwise it runs once ready
    await (await timelock.connect(proposer).schedule(...op(t, data, ESCAPE))).wait();
    await increaseTime(ESCAPE);
    await (await timelock.connect(executor).execute(...op(t, data, ESCAPE).slice(0, 5))).wait();
    expect(await target.value()).to.equal(9n);

    // Batches too
    const unpause = target.interface.encodeFunctionData("unpause");
    await (
      await timelock.connect(proposer).scheduleBatch([t, t], [0, 0], [unpause, data], ethers.ZeroHash, ethers.ZeroHash, ESCAPE)
    ).wait();
  });

  it("keeps a configured delay above the escape delay", async function () {
    const { proposer, engine, target, timelock } = await deploy({
      configs: (t) => [{ target: t, selector: sel("setValue(uint256)"), delay: 2 * ESCAPE, trustlineRequired: true }],
    });
    const t = await target.getAddress();
    const data = target.interface.encodeFunctionData("setValue", [9]);
    await (await engine.setShouldPass(false)).wait();
    await expect(timelock.connect(proposer).schedule(...op(t, data, ESCAPE))).to.be.revertedWithCustomError(
      timelock,
      "TimelockDelayTooShort"
    );
    await (await timelock.connect(proposer).schedule(...op(t, data, 2 * ESCAPE))).wait();
  });

  it("keeps the default delay at least one day, and at least the floor", async function () {
    const { proposer, executor, engine, timelock } = await deploy();
    const factory = await ethers.getContractFactory("TrustlinedTimelockController");
    const deployWith = async (minDelay, defaultDelay) =>
      factory.deploy(minDelay, defaultDelay, ESCAPE, GRACE, [], [], [], [], ethers.ZeroAddress, await engine.getAddress(), ethers.ZeroAddress);
    const refused = (promise, delay, shortest) =>
      expect(promise).to.be.revertedWithCustomError(timelock, "TimelockInvalidDefaultDelay").withArgs(delay, shortest);

    // At deployment
    expect(await timelock.MIN_DEFAULT_DELAY()).to.equal(BigInt(DAY));
    await refused(deployWith(0, 0), 0, DAY);
    await refused(deployWith(0, DAY - 1), DAY - 1, DAY);
    await refused(deployWith(3 * DAY, 2 * DAY), 2 * DAY, 3 * DAY);
    const shortest = await deployWith(0, DAY);
    expect(await shortest.getDefaultDelay()).to.equal(BigInt(DAY));

    // Through the timelock
    const self = await timelock.getAddress();
    let runs = 0;
    const run = async (name, value, delay) => {
      const call = op(self, timelock.interface.encodeFunctionData(name, [value]), delay, ethers.toBeHex(++runs, 32));
      await (await timelock.connect(proposer).schedule(...call)).wait();
      await increaseTime(delay);
      return timelock.connect(executor).execute(...call.slice(0, 5));
    };
    await refused(run("setDefaultDelay", 0, 2 * DAY), 0, DAY);
    await refused(run("setDefaultDelay", DAY - 1, 2 * DAY), DAY - 1, DAY);
    await (await run("updateDelay", 2 * DAY, 2 * DAY)).wait();
    await refused(run("setDefaultDelay", DAY, 2 * DAY), DAY, 2 * DAY);
    await (await run("updateDelay", 0, 2 * DAY)).wait();
    await expect(run("setDefaultDelay", DAY, 2 * DAY)).to.emit(timelock, "DefaultDelayChange").withArgs(2 * DAY, DAY);
    expect(await timelock.getDefaultDelay()).to.equal(BigInt(DAY));
    expect(await timelock.getOperationRequirements(self, timelock.interface.encodeFunctionData("updateDelay", [0])))
      .to.deep.equal([BigInt(DAY), true]);
  });

  it("keeps the escape delay at least the default delay, and needs it to shorten it", async function () {
    const { proposer, executor, engine, timelock } = await deploy();
    const self = await timelock.getAddress();
    const [deployer] = await ethers.getSigners();
    const factory = await ethers.getContractFactory("TrustlinedTimelockController");
    await expect(
      factory.deploy(HOUR, DAY, DAY - 1, GRACE, [], [], [], [], ethers.ZeroAddress, await engine.getAddress(), deployer.address)
    ).to.be.revertedWithCustomError(timelock, "TimelockInvalidEscapeDelay");

    const shorter = timelock.interface.encodeFunctionData("setEscapeDelay", [2 * DAY]);
    expect(await timelock.getOperationRequirements(self, shorter)).to.deep.equal([BigInt(ESCAPE), true]);
    await expect(timelock.connect(proposer).schedule(...op(self, shorter, 2 * DAY))).to.be.revertedWithCustomError(
      timelock,
      "TimelockDelayTooShort"
    );

    // The default delay cannot go above the escape delay
    const above = timelock.interface.encodeFunctionData("setDefaultDelay", [ESCAPE + 1]);
    await (await timelock.connect(proposer).schedule(...op(self, above, 2 * DAY))).wait();
    await increaseTime(2 * DAY);
    await expect(timelock.connect(executor).execute(...op(self, above, 2 * DAY).slice(0, 5))).to.be.revertedWithCustomError(
      timelock,
      "TimelockInvalidEscapeDelay"
    );

    // Below the default delay: refused; at the default delay: accepted
    const below = timelock.interface.encodeFunctionData("setEscapeDelay", [DAY]);
    await (await timelock.connect(proposer).schedule(...op(self, below, ESCAPE))).wait();
    await increaseTime(ESCAPE);
    await expect(timelock.connect(executor).execute(...op(self, below, ESCAPE).slice(0, 5))).to.be.revertedWithCustomError(
      timelock,
      "TimelockInvalidEscapeDelay"
    );
    await (await timelock.connect(proposer).schedule(...op(self, shorter, ESCAPE))).wait();
    await increaseTime(ESCAPE);
    await (await timelock.connect(executor).execute(...op(self, shorter, ESCAPE).slice(0, 5))).wait();
    expect(await timelock.getEscapeDelay()).to.equal(BigInt(2 * DAY));
  });

  describe("executeNow", function () {
    // `setValue` acts at once, with a proof; `unpause` at once, without one
    const immediate = (target) => [
      { target, selector: sel("setValue(uint256)"), delay: 0, trustlineRequired: true },
      { target, selector: sel("unpause()"), delay: 0, trustlineRequired: false },
    ];

    it("runs an operation configured with a zero delay right away, with a proof", async function () {
      const { proposer, engine, target, timelock } = await deploy({
        configs: immediate,
        minDelay: 0,
        openExecution: true,
      });
      const t = await target.getAddress();
      const data = target.interface.encodeFunctionData("setValue", [42]);

      await (await engine.setShouldPass(false)).wait();
      await expect(timelock.connect(proposer).executeNow(t, 0, data)).to.be.revertedWith("Not compliant");
      expect(await target.value()).to.equal(0n);

      await (await engine.setShouldPass(true)).wait();
      await expect(timelock.connect(proposer).executeNow(t, 0, data))
        .to.emit(timelock, "CallExecutedNow")
        .withArgs(t, 0, data);
      expect(await target.value()).to.equal(42n);

      // Configured without a proof
      await (await engine.setShouldPass(false)).wait();
      await (await timelock.connect(proposer).executeNow(t, 0, target.interface.encodeFunctionData("unpause"))).wait();
      expect(await target.paused()).to.equal(false);
    });

    it("refuses operations that must be scheduled", async function () {
      const { proposer, target, timelock } = await deploy({
        configs: (t) => [{ target: t, selector: sel("unpause()"), delay: HOUR, trustlineRequired: false }],
        minDelay: 0,
        openExecution: true,
      });
      const t = await target.getAddress();
      const self = await timelock.getAddress();
      const notImmediate = (to, data) =>
        expect(timelock.connect(proposer).executeNow(to, 0, data)).to.be.revertedWithCustomError(
          timelock,
          "TimelockOperationNotImmediate"
        );

      await notImmediate(t, target.interface.encodeFunctionData("unpause")); // configured with a delay
      await notImmediate(self, timelock.interface.encodeFunctionData("setDefaultDelay", [DAY])); // the timelock itself
      await expect(
        timelock.connect(proposer).executeNow(t, 0, target.interface.encodeFunctionData("setValue", [1]))
      ).to.be.revertedWithCustomError(timelock, "TimelockOperationNotConfigured");
    });

    it("refuses a zero delay while the floor is above zero", async function () {
      const { proposer, target, timelock } = await deploy({ configs: immediate, openExecution: true });
      const data = target.interface.encodeFunctionData("unpause");
      await expect(
        timelock.connect(proposer).executeNow(await target.getAddress(), 0, data)
      ).to.be.revertedWithCustomError(timelock, "TimelockOperationNotImmediate");
    });

    it("needs a proposer, who must also be an executor when executors are set", async function () {
      const open = await deploy({ configs: immediate, minDelay: 0, openExecution: true });
      const data = open.target.interface.encodeFunctionData("unpause");
      for (const account of [open.stranger, open.canceller]) {
        await expect(
          open.timelock.connect(account).executeNow(await open.target.getAddress(), 0, data)
        ).to.be.revertedWithCustomError(open.timelock, "AccessControlUnauthorizedAccount");
      }

      const closed = await deploy({ configs: immediate, minDelay: 0 });
      const t = await closed.target.getAddress();
      for (const account of [closed.proposer, closed.executor]) {
        await expect(closed.timelock.connect(account).executeNow(t, 0, data)).to.be.revertedWithCustomError(
          closed.timelock,
          "AccessControlUnauthorizedAccount"
        );
      }
      const executorRole = await closed.timelock.EXECUTOR_ROLE();
      const grant = closed.timelock.interface.encodeFunctionData("grantRole", [executorRole, closed.proposer.address]);
      const self = await closed.timelock.getAddress();
      await (await closed.timelock.connect(closed.proposer).schedule(...op(self, grant, 2 * DAY))).wait();
      await increaseTime(2 * DAY);
      await (await closed.timelock.connect(closed.executor).execute(...op(self, grant, 2 * DAY).slice(0, 5))).wait();
      await (await closed.timelock.connect(closed.proposer).executeNow(t, 0, data)).wait();
      expect(await closed.target.paused()).to.equal(false);
    });
  });
});

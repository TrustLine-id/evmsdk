const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("Trustlined integration paths", function () {
  async function deployMockValidationEngine() {
    const mockFactory = await ethers.getContractFactory("MockValidationEngine");
    const mock = await mockFactory.deploy();
    await mock.waitForDeployment();
    return mock;
  }

  async function deployNonValidationEngine() {
    const badFactory = await ethers.getContractFactory("NonValidationEngine");
    const bad = await badFactory.deploy();
    await bad.waitForDeployment();
    return bad;
  }

  describe("non-upgradeable Trustlined", function () {
    it("uses provided proxy directly", async function () {
      const [deployer, recipient] = await ethers.getSigners();
      const mock = await deployMockValidationEngine();
      await (await mock.initialize(deployer.address)).wait();

      const clientFactory = await ethers.getContractFactory("TestTrustlinedClient");
      const client = await clientFactory.deploy(ethers.ZeroAddress, await mock.getAddress(), ethers.ZeroAddress);
      await client.waitForDeployment();

      expect(await client.validationEngine()).to.equal(await mock.getAddress());
      await expect(client.guardedNoArgs()).to.not.be.reverted;
      await expect(client.guardedWithAddress(recipient.address)).to.not.be.reverted;
    });

    it("deploys validation engine proxy when only logic is provided", async function () {
      const [deployer, recipient] = await ethers.getSigners();
      const logic = await deployMockValidationEngine();

      const clientFactory = await ethers.getContractFactory("TestTrustlinedClient");
      const client = await clientFactory.deploy(await logic.getAddress(), ethers.ZeroAddress, deployer.address);
      await client.waitForDeployment();

      const validationEngineProxy = await client.validationEngine();
      expect(validationEngineProxy).to.not.equal(ethers.ZeroAddress);
      expect(validationEngineProxy).to.not.equal(await logic.getAddress());

      const proxiedEngine = await ethers.getContractAt("MockValidationEngine", validationEngineProxy);
      expect(await proxiedEngine.owner()).to.equal(deployer.address);

      await expect(client.guardedNoArgs()).to.not.be.reverted;
      await expect(client.guardedWithAddress(recipient.address)).to.not.be.reverted;
    });

    it("rejects provided proxy that does not implement the validation interface", async function () {
      const bad = await deployNonValidationEngine();
      const clientFactory = await ethers.getContractFactory("TestTrustlinedClient");

      await expect(
        clientFactory.deploy(ethers.ZeroAddress, await bad.getAddress(), ethers.ZeroAddress)
      ).to.be.revertedWith("Invalid validation engine");
    });
  });

  describe("engine owner", function () {
    async function deployThroughFactory(contractName, args) {
      const create2 = await (await ethers.getContractFactory("TestCreate2Factory")).deploy();
      await create2.waitForDeployment();
      const contractFactory = await ethers.getContractFactory(contractName);
      const initCode = (await contractFactory.getDeployTransaction(...args)).data;
      const receipt = await (await create2.deploy(initCode, ethers.ZeroHash)).wait();
      const deployed = create2.interface.parseLog(receipt.logs.find((l) => l.address === create2.target)).args.deployed;
      return ethers.getContractAt(contractName, deployed);
    }

    it("gives a new engine to the explicit owner, not to the deployer", async function () {
      const [, owner] = await ethers.getSigners();
      const logic = await deployMockValidationEngine();
      const clientFactory = await ethers.getContractFactory("TestTrustlinedClient");
      const client = await clientFactory.deploy(await logic.getAddress(), ethers.ZeroAddress, owner.address);
      await client.waitForDeployment();

      const engine = await ethers.getContractAt("MockValidationEngine", await client.validationEngine());
      expect(await engine.owner()).to.equal(owner.address);
    });

    it("gives a new engine to the explicit owner when deployed through a factory", async function () {
      const [, owner] = await ethers.getSigners();
      const logic = await deployMockValidationEngine();
      const client = await deployThroughFactory("TestTrustlinedClient", [
        await logic.getAddress(),
        ethers.ZeroAddress,
        owner.address,
      ]);
      const engine = await ethers.getContractAt("MockValidationEngine", await client.validationEngine());
      expect(await engine.owner()).to.equal(owner.address);
      await expect(client.guardedNoArgs()).to.not.be.reverted;
    });

    it("rejects a zero owner for a new engine", async function () {
      const logic = await deployMockValidationEngine();
      const clientFactory = await ethers.getContractFactory("TestTrustlinedClient");
      await expect(
        clientFactory.deploy(await logic.getAddress(), ethers.ZeroAddress, ethers.ZeroAddress)
      ).to.be.revertedWith("Invalid initial owner");
    });

    it("lets only the engine admin reuse it, whatever owner is passed", async function () {
      const [admin, stranger] = await ethers.getSigners();
      const engine = await deployMockValidationEngine();
      await (await engine.initialize(admin.address)).wait();

      const strangerFactory = await ethers.getContractFactory("TestTrustlinedClient", stranger);
      await expect(
        strangerFactory.deploy(ethers.ZeroAddress, await engine.getAddress(), admin.address)
      ).to.be.revertedWith("Invalid validation engine admin");
    });
  });

  describe("upgradeable TrustlinedUpgradeable", function () {
    it("initializes through proxy storage and sets validation engine", async function () {
      const [deployer, recipient] = await ethers.getSigners();

      const engineLogic = await deployMockValidationEngine();

      const clientImplFactory = await ethers.getContractFactory("TestTrustlinedUpgradeableClient");
      const clientImpl = await clientImplFactory.deploy();
      await clientImpl.waitForDeployment();

      const proxyFactory = await ethers.getContractFactory("ERC1967Proxy");
      const initData = clientImplFactory.interface.encodeFunctionData("initialize", [
        await engineLogic.getAddress(),
        ethers.ZeroAddress,
        deployer.address,
      ]);
      const clientProxy = await proxyFactory.deploy(await clientImpl.getAddress(), initData);
      await clientProxy.waitForDeployment();

      const client = await ethers.getContractAt("TestTrustlinedUpgradeableClient", await clientProxy.getAddress());
      const validationEngineProxy = await client.validationEngine();
      expect(validationEngineProxy).to.not.equal(ethers.ZeroAddress);
      expect(validationEngineProxy).to.not.equal(await engineLogic.getAddress());

      const proxiedEngine = await ethers.getContractAt("MockValidationEngine", validationEngineProxy);
      expect(await proxiedEngine.owner()).to.equal(deployer.address);

      await expect(client.guardedNoArgs()).to.not.be.reverted;
      await expect(client.guardedWithAddress(recipient.address)).to.not.be.reverted;
      await expect(
        client.initialize(await engineLogic.getAddress(), ethers.ZeroAddress, deployer.address)
      ).to.be.revertedWithCustomError(
        client,
        "InvalidInitialization"
      );
    });

    it("rejects provided proxy that does not implement the validation interface", async function () {
      const bad = await deployNonValidationEngine();

      const clientImplFactory = await ethers.getContractFactory("TestTrustlinedUpgradeableClient");
      const clientImpl = await clientImplFactory.deploy();
      await clientImpl.waitForDeployment();

      const proxyFactory = await ethers.getContractFactory("ERC1967Proxy");
      const initData = clientImplFactory.interface.encodeFunctionData("initialize", [
        ethers.ZeroAddress,
        await bad.getAddress(),
        ethers.ZeroAddress,
      ]);

      await expect(proxyFactory.deploy(await clientImpl.getAddress(), initData)).to.be.revertedWith(
        "Invalid validation engine"
      );
    });
  });
});

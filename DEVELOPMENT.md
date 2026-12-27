# 开发与发布

## 本地开发

```sh
npm ci
npm test
npm run check
npm run package
```

安装包输出到 `deliverables/`。验证范围见 [TESTING.md](TESTING.md)。

## 自动发布（推送到 `main` 即自动递增版本并发布）

[.github/workflows/publish.yml](.github/workflows/publish.yml) 在每次推送到 `main` 分支时自动触发（无需手动改版本号或打 tag），拆分为三个阶段：

1. **`build`**：检出最新 `main` → 自动递增 patch 版本号（如 `0.1.20` → `0.1.21`，同步更新 `package.json` 与 `package-lock.json`）→ 类型检查 → 单元测试 → 打包 VSIX → 保存 artifact → 回推 `chore(release): v<version> [skip ci]` 提交和对应 `v<version>` 标签。测试或打包失败不会回推版本号。
2. **`github-release`**：零额外配置，自动创建对应 `v<version>` 的 GitHub Release，生成变更日志并挂载 `.vsix` 安装包。
3. **`marketplace`**：在 `marketplace` 环境中发布到 VS Code Marketplace。支持三种认证方式（按优先级自动选择）：
   - **Trusted Publishing / OIDC（默认推荐，零密钥）**：无需在 GitHub 存任何 secret 或配置 Azure。只需在 [Visual Studio Marketplace 管理后台](https://marketplace.visualstudio.com/manage) 进入 Publisher **DynamicLoader** → **Trusted Publishing** → **Create**，填写：
     - **Repository Owner**：`DynamicLoader`
     - **Repository**：`DiffReview`
     - **Workflow**：`publish.yml`
     - **Environment**：`marketplace`
     并在 GitHub 仓库 **Settings → Environments** 创建名为 `marketplace` 的环境（注意：**不要**把该环境的部署限制为仅 `v*` 标签，应允许 `main` 分支，因为工作流是在 `main` 推送事件上运行的）。未配置 `AZURE_CLIENT_ID` 和 `VSCE_PAT` 时，工作流自动使用 `vsce publish --oidc` 发布。
   - **Microsoft Entra ID（可选）**：在 GitHub 仓库 Variables 中配置 `AZURE_CLIENT_ID` 和 `AZURE_TENANT_ID`，并将对应主体添加到 Marketplace publisher（subject 为 `repo:DynamicLoader/DiffReview:environment:marketplace`）。工作流通过 `azure/login` 登录，再用 `vsce publish --azure-credential` 发布。
   - **PAT（兼容旧配置）**：在仓库 Secrets 中配置 `VSCE_PAT`（不设置 `AZURE_CLIENT_ID`）。微软已宣布全局 PAT 于 2026-12-01 停用，新配置请直接使用 Trusted Publishing。

### 使用说明

- **日常发版**：直接推送代码到 `main` 即可自动递增 patch 版本并发布。
- **跳过某次推送的发版**：在 commit message 中包含 `[skip release]`（或 `[skip ci]`）。
- **发 minor / major 版本**：在 GitHub Actions 页面点击 **Run workflow**，选择 `bump: minor` 或 `bump: major` 手动触发。
- **注意**：由于 CI 会往 `main` 回推一个 `chore(release): v... [skip ci]` 提交，本地下次推送前执行一次 `git pull --rebase` 即可；若为 `main` 开启了分支保护，需确保允许 GitHub Actions 推送或放开该限制。

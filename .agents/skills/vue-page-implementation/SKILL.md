---
name: vue-page-implementation
description: 依据数字孪生需求、UI规格和REST/实时契约实现Vue页面、组件与状态。
---

# Vue 页面实现

先读取对应需求、UI、契约、`.agents/repowiki.md` 和 Vue/契约规则。沿用 Composition API、Pinia、现有 Axios/Socket.IO 单例、共享 DTO 和 Widget/渲染内核；页面不重复实现续期、统一错误或实时协议。实现后覆盖加载、空态、失败、权限、保存/发布和实时断线状态，并运行前端 typecheck。

# Quick Start — run a Colab notebook, open the chat

You do **not** need to create a website, a Cloudflare account, or install the model on your PC. The chat app is already provided. You only need a browser and a Google account with Google Colab.

> **Caution:** Quick Start has **no compaction, no persistent Google Drive caching, no image generation, and no local coding agent**. For persistent Drive caching (so fresh Colab VMs skip redownloading) and the full workspace, use [Advanced Setup](https://github.com/zamsonl/zero-gpu-with-local-ai/blob/main/docs/SETUP.md) and **DOWNLOAD ME.zip**.

> **Tip — Google AI Pro (student price ~RM 24/month):** Free Colab's T4 GPU (16 GB) works for trying it out. If you want **better GPUs** (**L4 24 GB** or **A100 40–80 GB**), longer/more reliable sessions, and extra Google Drive storage for Advanced Setup's persistent model cache, **Google AI Pro** offers student pricing around **RM 24/month** in Malaysia (pricing and student eligibility vary by region).

## 1. Open the notebook in Google Colab

[Open the Quick Start notebook in Google Colab](https://colab.research.google.com/github/zamsonl/zero-gpu-with-local-ai/blob/main/notebooks/colab.ipynb).

If that link does not open it: go to [colab.research.google.com](https://colab.research.google.com/), choose **File → Upload notebook**, and upload `notebooks/colab.ipynb` from this ZIP. Keep your notebook **private**.

## 2. Choose your GPU and run

Choose **Runtime → Change runtime type** and pick:
- **T4 GPU (16 GB)** on the free tier (`auto` picks Qwen 27B `IQ3_M` up to 32K context)
- **L4 GPU (24 GB)** on Google AI Pro / Colab Pro (`auto` picks Qwen 27B `Q4_K_P` up to 65K context)
- **A100 GPU (40–80 GB)** on Google AI Pro / Colab Pro (`auto` picks Qwen 27B `Q5_K_P` up to 98K context)

Leave the settings cell unchanged for your first run, then choose **Runtime → Run all** and keep the Colab tab open.

Wait for **READY**. Installation, downloads and GPU loading take a few minutes. A fresh Quick Start session downloads the model again because Quick Start does not mount a persistent Google Drive cache.

## 3. Click “Open the chat”

Click **Open the chat** in the notebook output. The supplied browser app connects automatically. No website deployment is required.

If the supplied page is unavailable, double-click `web/index.html` in this ZIP. On its connection screen, paste the **whole link** printed by your notebook. It contains the server address and connection key, so the separate Key field can stay empty.

Keep that link private. Anyone with it can use your running model. Do not publish notebook outputs or share the link.

## When you finish

In the chat's **⋯** menu, choose **Shut the server down**. Also verify the Colab runtime is disconnected (**Runtime → Disconnect and delete runtime**) so it stops using compute units. Closing the chat tab alone does not prove that the GPU stopped.

## Chats and longer conversations

Chats are saved in that browser on that device. Use **Settings → Your chats → Export all** for a backup, or **Import** to move them. Clearing browser data or using a private window can remove history. The supplied hosted app and the local file have separate browser storage.

Quick Start does not summarize earlier messages. When the input budget is reached it leaves older messages out of the active prompt; they remain in the saved transcript. Start a new chat or use Advanced Setup when you need compaction and longer tasks.

## Common fixes

| What you see | What to do |
| --- | --- |
| No GPU available | Choose **Runtime → Change runtime type** and select T4, L4 or A100 GPU. Free T4s can be temporarily busy; retry later or upgrade to Google AI Pro (~RM 24/month student price). |
| Offline | Run the notebook, wait for READY and paste its newest link. |
| Wrong key | Paste the whole newest link printed by the current Colab run. |
| Downloading again | Expected in Quick Start. Use [Advanced Setup](SETUP.md) for the persistent Google Drive cache workflow. |
| Older instructions seem forgotten | Quick Start has no compaction. Back up the chat and use Advanced Setup for longer work. |

The Google account and Colab runtime are yours. Check Colab's [official FAQ](https://research.google.com/colaboratory/faq.html) for runtime limits, quotas, and permitted uses.

# DropLink — Project Overview

Version: 0.1 | Status: Draft

## Vision
Connect. Share. Done.

DropLink is a browser-based cross-device sharing application for files, plain text and links without mandatory registration or permanent server-side content storage.

## Problem
Everyday users often rely on messaging apps, email or cloud storage to move content between devices. DropLink aims to reduce those steps.

## Target users
Students, developers, working professionals and everyday mobile and desktop users. These personas are hypotheses, not validated research.

## Approach
React and TypeScript frontend; ASP.NET Core and SignalR for session coordination and signaling; WebRTC DataChannels for encrypted transport. Start with temporary in-memory sessions and no database. Direct connections are not guaranteed on every network.

## Learning objectives
Networking, real-time communication, binary data, chunking, backpressure, security, testing, accessibility and deployment.

## Constraints
Zero additional expenditure; no paid services or temporary paid-service trials. Free public hosting and relay bandwidth are not guaranteed. Local development is the fallback. No permanent server-side content storage.

## Success
Two supported browsers can pair with explicit approval, exchange a file or text, and correctly handle rejection, cancellation and failure.

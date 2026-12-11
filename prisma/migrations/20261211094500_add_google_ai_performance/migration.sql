-- CreateTable
CREATE TABLE "GoogleAiProperty" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "property" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "platform" TEXT,
    "handle" TEXT,
    "connected" BOOLEAN NOT NULL DEFAULT false,
    "shadowedBy" TEXT,
    CONSTRAINT "GoogleAiProperty_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "GoogleAiSync" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "propertyId" TEXT NOT NULL,
    "searchType" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Pending Sync',
    "latestDate" TEXT,
    "historicalNext" TEXT,
    "refreshNext" TEXT,
    "refreshTarget" TEXT,
    "refreshFloor" TEXT,
    "lastSuccess" DATETIME,
    "retryAfter" DATETIME,
    "errorCode" INTEGER,
    CONSTRAINT "GoogleAiSync_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "GoogleAiProperty" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "GoogleAiDay" (
    "syncId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "snapshot" TEXT NOT NULL,
    "hasAiData" BOOLEAN NOT NULL,
    "rowCount" INTEGER NOT NULL,

    PRIMARY KEY ("syncId", "date"),
    CONSTRAINT "GoogleAiDay_syncId_fkey" FOREIGN KEY ("syncId") REFERENCES "GoogleAiSync" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "GoogleAiAlert" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "propertyId" TEXT NOT NULL,
    "searchType" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    CONSTRAINT "GoogleAiAlert_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "GoogleAiProperty" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "GoogleAiSettings" (
    "userId" TEXT NOT NULL PRIMARY KEY,
    "minImpressions" INTEGER NOT NULL DEFAULT 100,
    "lastDiscovery" TEXT,
    CONSTRAINT "GoogleAiSettings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "GoogleAiLease" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "holder" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "GoogleAiProperty_userId_property_key" ON "GoogleAiProperty"("userId", "property");

-- CreateIndex
CREATE UNIQUE INDEX "GoogleAiSync_propertyId_searchType_key" ON "GoogleAiSync"("propertyId", "searchType");

-- CreateIndex
CREATE UNIQUE INDEX "GoogleAiAlert_propertyId_searchType_date_kind_subject_key" ON "GoogleAiAlert"("propertyId", "searchType", "date", "kind", "subject");
